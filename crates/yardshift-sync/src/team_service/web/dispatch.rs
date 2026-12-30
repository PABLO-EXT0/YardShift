use super::*;
use serde_json::{json, Value};
use std::collections::HashSet;
use yardshift_core::board::{
    build_day_view, is_reserved_carryover_truck, legacy_matches, normalize_row, parse_mode,
    previous_day_solo2_rows, previous_day_solo2_starts, recent_days_rows, touch_day, validate_date,
};
use yardshift_core::{
    can_reuse_pair, check_truck_eligibility, format_copy_trucks, format_spare_list,
    parse_issue_report_detailed, parse_sheet, plan_assignments_with_context, spare_choices,
    AssignmentRow, DispatchSettings, Truck, TruckStatus,
};

pub(super) fn routes() -> Router<WebState> {
    Router::new()
        .route("/web/board/:date", get(board))
        .route("/web/action", post(action))
        .route("/web/read", post(read))
}

type WebResult<T> = Result<T, WebError>;

#[derive(Debug)]
struct WebError(StatusCode, String);

impl From<ApiError> for WebError {
    fn from(error: ApiError) -> Self {
        Self(
            error.0,
            error
                .0
                .canonical_reason()
                .unwrap_or("Team request failed")
                .into(),
        )
    }
}

impl From<String> for WebError {
    fn from(message: String) -> Self {
        Self(StatusCode::UNPROCESSABLE_ENTITY, message)
    }
}

impl IntoResponse for WebError {
    fn into_response(self) -> Response {
        (self.0, Json(json!({ "message": self.1 }))).into_response()
    }
}

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct RowPatch {
    name: Option<String>,
    truck: Option<String>,
    time: Option<String>,
    cycle: Option<String>,
    route: Option<String>,
    priority_tour: Option<bool>,
    locked: Option<bool>,
    alert_muted: Option<bool>,
}

impl RowPatch {
    fn apply(self, mut row: AssignmentRow, settings: &DispatchSettings) -> AssignmentRow {
        if let Some(v) = self.name {
            row.name = v;
        }
        if let Some(v) = self.truck {
            row.truck = v;
            row.exception_stamp.clear();
        }
        if let Some(v) = self.time {
            row.time = v;
        }
        if let Some(v) = self.cycle {
            row.cycle = v;
        }
        if let Some(v) = self.route {
            row.route = v;
            row.priority_tour = settings.is_priority_tour(&row.route);
        }
        if let Some(v) = self.priority_tour {
            row.priority_tour = v;
        }
        if let Some(v) = self.locked {
            row.locked = v;
        }
        if let Some(v) = self.alert_muted {
            row.alert_muted = v;
        }
        normalize_row(row, settings)
    }
}

#[derive(Deserialize)]
struct Request {
    date: String,
    revision: u64,
    #[serde(flatten)]
    op: Action,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum Action {
    AddAssignmentRow {
        row: RowPatch,
        index: Option<usize>,
    },
    UpdateAssignmentRow {
        row_index: usize,
        patch: RowPatch,
        #[serde(default)]
        confirm_exception: bool,
    },
    DeleteAssignmentRow {
        row_index: usize,
    },
    SetRowsAlertMuted {
        row_indices: Vec<usize>,
        muted: bool,
    },
    ReorderAssignmentRow {
        from_index: usize,
        to_index: usize,
    },
    SwapOrReplace {
        target_row: usize,
        source_row: Option<usize>,
        truck_id: Option<String>,
        #[serde(default)]
        force: bool,
    },
    AutoAssign {
        #[serde(default)]
        fill_empty_only: bool,
    },
    ParseAndApplySheet {
        text: String,
        mode: String,
    },
    UpsertTruck {
        truck: Truck,
    },
    DeleteTruck {
        truck_id: String,
    },
    BulkSetTruckStatus {
        truck_ids: Vec<String>,
        status: TruckStatus,
        note: Option<String>,
    },
    UpdateSettings {
        settings: Box<DispatchSettings>,
    },
    ImportIssues {
        text: String,
        #[serde(default)]
        keep_blocked_ids: Vec<String>,
        #[serde(default)]
        pin_blocked_ids: Vec<String>,
    },
}

async fn board(
    State(state): State<WebState>,
    headers: HeaderMap,
    RoutePath(date): RoutePath<String>,
) -> WebResult<Json<Value>> {
    let store = state.service.workspace.lock().await;
    let workspace = store.as_ref().ok_or_else(ApiError::unauthorized)?;
    authenticate_web(workspace, &headers)?;
    browser_date(&date)?;
    let data = &workspace.snapshot.data;
    let view = build_day_view(date.trim(), data, false);
    Ok(Json(json!({
        "date": view.date, "data": data, "rows": view.rows, "carryover_rows": view.carryover_rows,
        "issues": view.issues, "spares": view.free_spares, "spare_sleepers": view.counts.spare_sleepers,
        "can_undo": false, "preview_mode": false,
    })))
}

async fn action(
    State(state): State<WebState>,
    headers: HeaderMap,
    Json(request): Json<Request>,
) -> WebResult<Json<Value>> {
    same_origin(&state, &headers)?;
    let mut store = state.service.workspace.lock().await;
    let mut workspace = store.as_ref().ok_or_else(ApiError::unauthorized)?.clone();
    let (_, actor) = authenticate_web(&workspace, &headers)?;
    if !actor.role.can_edit()
        || (matches!(request.op, Action::UpdateSettings { .. }) && actor.role != Role::Owner)
    {
        return Err(ApiError::forbidden().into());
    }
    if request.revision != workspace.snapshot.revision {
        return Err(WebError(
            StatusCode::CONFLICT,
            "Someone saved a newer version. Reload the board before applying this change again."
                .into(),
        ));
    }
    let date = browser_date(&request.date)?;
    let key = date.to_string();
    let rev = request
        .revision
        .checked_add(1)
        .ok_or_else(ApiError::internal)?;
    let original = workspace.snapshot.data.clone();
    let (message, changes) = apply(&mut workspace.snapshot.data, &key, date, rev, request.op)?;
    if workspace.snapshot.data != original {
        normalize(&mut workspace.snapshot.data)?;
        workspace.snapshot.revision = rev;
        workspace.snapshot.updated_at = now();
        workspace.snapshot.data.revision = rev;
        workspace
            .snapshot
            .data
            .updated_at
            .clone_from(&workspace.snapshot.updated_at);
        workspace.snapshot.data.updated_by.clone_from(&actor.id);
        record(
            &mut workspace,
            &actor,
            format!("{key}: {message}"),
            String::new(),
        );
        state.service.save(&workspace)?;
        *store = Some(workspace.clone());
    }
    let view = build_day_view(&key, &workspace.snapshot.data, false);
    Ok(Json(json!({
        "data": workspace.snapshot.data, "issues": view.issues, "carryover_rows": view.carryover_rows,
        "spares": view.free_spares, "spare_sleepers": view.counts.spare_sleepers, "can_undo": false,
        "message": message, "changes": changes,
    })))
}

fn apply(
    data: &mut FleetData,
    key: &str,
    date: NaiveDate,
    rev: u64,
    op: Action,
) -> Result<(String, Vec<String>), String> {
    let day_too_old =
        date < (Utc::now().date_naive() - Duration::days(i64::from(data.settings.retention_days)));
    if day_too_old
        && matches!(
            &op,
            Action::AddAssignmentRow { .. }
                | Action::UpdateAssignmentRow { .. }
                | Action::DeleteAssignmentRow { .. }
                | Action::SetRowsAlertMuted { .. }
                | Action::ReorderAssignmentRow { .. }
                | Action::SwapOrReplace { .. }
                | Action::AutoAssign { .. }
                | Action::ParseAndApplySheet { .. }
        )
    {
        return Err("That assignment date is outside the workspace retention period.".into());
    }
    let mut changes = Vec::new();
    let mut row_changed = false;
    let message = match op {
        Action::AddAssignmentRow { row, index } => {
            let row = row.apply(AssignmentRow::default(), &data.settings);
            ensure_not_reserved(data, key, &row.truck)?;
            let day = data.days.entry(key.to_owned()).or_default();
            day.rows
                .insert(index.unwrap_or(day.rows.len()).min(day.rows.len()), row);
            row_changed = true;
            "Row added".into()
        }
        Action::UpdateAssignmentRow {
            row_index,
            patch,
            confirm_exception,
        } => {
            let old = row_at(data, key, row_index)?;
            let mut row = patch.apply(old.clone(), &data.settings);
            if row.truck != old.truck {
                ensure_not_reserved(data, key, &row.truck)?;
            }
            if confirm_exception
                && check_truck_eligibility(&row, &row.truck, &data.fleet, &data.settings, false)
                    .is_some_and(|i| i.code == "sleeper_required")
            {
                row.exception_stamp = row.stamp();
            }
            data.days.entry(key.to_owned()).or_default().rows[row_index] = row;
            row_changed = true;
            "Row updated".into()
        }
        Action::DeleteAssignmentRow { row_index } => {
            row_at(data, key, row_index)?;
            data.days
                .entry(key.to_owned())
                .or_default()
                .rows
                .remove(row_index);
            row_changed = true;
            "Row removed".into()
        }
        Action::SetRowsAlertMuted { row_indices, muted } => {
            if let Some(day) = data.days.get_mut(key) {
                for index in row_indices {
                    if let Some(row) = day.rows.get_mut(index) {
                        row_changed |= row.alert_muted != muted;
                        row.alert_muted = muted;
                    }
                }
            }
            "Row alerts updated".into()
        }
        Action::ReorderAssignmentRow {
            from_index,
            to_index,
        } => {
            row_at(data, key, from_index)?;
            row_at(data, key, to_index)?;
            if from_index != to_index {
                let rows = &mut data.days.entry(key.to_owned()).or_default().rows;
                let row = rows.remove(from_index);
                rows.insert(to_index, row);
                row_changed = true;
            }
            "Row moved".into()
        }
        Action::SwapOrReplace {
            target_row,
            source_row,
            truck_id,
            force,
        } => {
            let target = row_at(data, key, target_row)?;
            let prior = target.truck.trim().to_uppercase();
            let source = source_row
                .filter(|i| *i != target_row)
                .map(|i| row_at(data, key, i))
                .transpose()?;
            let unit = truck_id
                .as_deref()
                .or(source.map(|r| r.truck.as_str()))
                .unwrap_or_default()
                .trim()
                .to_uppercase();
            if unit != prior {
                ensure_not_reserved(data, key, &unit)?;
                if source.is_some() {
                    ensure_not_reserved(data, key, &prior)?;
                }
            }
            let mut stamp = String::new();
            if !unit.is_empty() {
                let truck = data
                    .fleet
                    .get(&unit)
                    .ok_or_else(|| format!("{unit}: Unknown truck"))?;
                if truck.status != TruckStatus::Active {
                    return Err(format!("{unit} is not available for assignment."));
                }
                if let Some(issue) =
                    check_truck_eligibility(target, &unit, &data.fleet, &data.settings, false)
                {
                    if !force || issue.code != "sleeper_required" {
                        return Err(issue.message);
                    }
                    let mut row = target.clone();
                    row.truck.clone_from(&unit);
                    stamp = row.stamp();
                }
                if !force
                    && data.days[key].rows.iter().enumerate().any(|(i, r)| {
                        i != target_row
                            && Some(i) != source_row
                            && r.truck.trim().eq_ignore_ascii_case(&unit)
                            && !can_reuse_pair(r, target, &data.settings)
                    })
                {
                    return Err(format!("{unit} is already assigned to another row."));
                }
            }
            if let Some(source) = source.filter(|_| !prior.is_empty()) {
                let truck = data
                    .fleet
                    .get(&prior)
                    .ok_or_else(|| format!("{prior}: Unknown truck"))?;
                if truck.status != TruckStatus::Active {
                    return Err(format!("{prior} is not available for assignment."));
                }
                if let Some(issue) =
                    check_truck_eligibility(source, &prior, &data.fleet, &data.settings, false)
                {
                    return Err(issue.message);
                }
            }
            let rows = &mut data.days.entry(key.to_owned()).or_default().rows;
            if let Some(index) = source_row.filter(|i| *i != target_row) {
                rows[index].truck = prior;
                rows[index].exception_stamp.clear();
            }
            rows[target_row].truck = unit;
            rows[target_row].exception_stamp = stamp;
            row_changed = true;
            "Truck assignment updated".into()
        }
        Action::AutoAssign { fill_empty_only } => {
            let mut rows = data
                .days
                .get(key)
                .map(|d| d.rows.clone())
                .unwrap_or_default();
            if rows.is_empty() {
                return Err("Add or paste rows before assigning trucks.".into());
            }
            let len = rows.len();
            let recent = recent_days_rows(data, date, 3);
            let context: Vec<_> = recent.iter().map(Vec::as_slice).collect();
            rows.extend(
                previous_day_solo2_rows(data, date)
                    .into_iter()
                    .map(|entry| {
                        let mut row = entry.row;
                        row.locked = true;
                        row
                    }),
            );
            rows = plan_assignments_with_context(
                &rows,
                &data.fleet,
                &context,
                &data.settings,
                fill_empty_only,
                Some(date),
            );
            rows.truncate(len);
            data.days.entry(key.to_owned()).or_default().rows = rows;
            row_changed = true;
            "Auto-assign complete".into()
        }
        Action::ParseAndApplySheet { text, mode } => {
            let rows = data
                .days
                .get(key)
                .map(|d| d.rows.as_slice())
                .unwrap_or_default();
            let parsed = parse_sheet(&text, parse_mode(&mode)?, rows, &data.settings)
                .map_err(|e| e.to_string())?;
            let reserved = previous_day_solo2_starts(data, date);
            if parsed.iter().any(|row| {
                reserved.iter().any(|entry| {
                    row.truck
                        .trim()
                        .eq_ignore_ascii_case(entry.row.truck.trim())
                        && !legacy_matches(row, entry, date)
                })
            }) {
                return Err("Paste includes a truck still reserved for yesterday's Solo 2 carry-over. Remove or replace it and paste again.".into());
            }
            data.days.entry(key.to_owned()).or_default().rows = parsed;
            row_changed = true;
            "Sheet imported".into()
        }
        Action::UpsertTruck { mut truck } => {
            truck.id = label(&truck.id)
                .map_err(|_| "Enter a valid truck ID.".to_string())?
                .to_uppercase();
            truck.make = truck.make.trim().to_owned();
            truck.updated_rev = rev;
            let message = format!("Saved truck {}", truck.id);
            data.fleet.insert(truck.id.clone(), truck);
            message
        }
        Action::DeleteTruck { truck_id } => {
            if data.fleet.remove(&truck_id.trim().to_uppercase()).is_none() {
                return Err("Truck not found.".into());
            }
            "Truck removed from fleet".into()
        }
        Action::BulkSetTruckStatus {
            truck_ids,
            status,
            note,
        } => {
            let mut changed = 0;
            for id in truck_ids {
                if let Some(truck) = data.fleet.get_mut(&id.trim().to_uppercase()) {
                    truck.status = status;
                    truck.note = note.as_deref().unwrap_or_default().trim().to_owned();
                    truck.updated_rev = rev;
                    changed += 1;
                }
            }
            format!("Updated {changed} truck statuses")
        }
        Action::UpdateSettings { settings } => {
            data.settings = *settings;
            "Shared dispatch rules updated".into()
        }
        Action::ImportIssues {
            text,
            keep_blocked_ids,
            pin_blocked_ids,
        } => {
            let pinned: HashSet<_> = pin_blocked_ids
                .iter()
                .map(|id| id.trim().to_uppercase())
                .collect();
            let keep: HashSet<_> = keep_blocked_ids
                .iter()
                .map(|id| id.trim().to_uppercase())
                .chain(pinned.iter().cloned())
                .collect();
            let (mut fleet, notes, _, _) =
                parse_issue_report_detailed(&text, &data.fleet, &data.settings, &keep)
                    .map_err(|e| e.to_string())?;
            for (id, truck) in &mut fleet {
                if pinned.contains(id) {
                    truck.pinned_status = true;
                }
                if data.fleet.get(id) != Some(truck) {
                    truck.updated_rev = rev;
                }
            }
            data.fleet = fleet;
            data.issues_updated_at = now();
            changes = notes;
            format!("Processed {} issue updates", changes.len())
        }
    };
    if row_changed {
        touch_day(data.days.entry(key.to_owned()).or_default(), rev);
    }
    Ok((message, changes))
}

fn browser_date(value: &str) -> Result<NaiveDate, String> {
    let date = validate_date(value)?;
    if value.len() != 10 || date.to_string() != value {
        return Err("Assignment date must use YYYY-MM-DD.".into());
    }
    Ok(date)
}

fn row_at<'a>(data: &'a FleetData, key: &str, index: usize) -> Result<&'a AssignmentRow, String> {
    data.days
        .get(key)
        .and_then(|d| d.rows.get(index))
        .ok_or_else(|| "Row not found.".into())
}

fn ensure_not_reserved(data: &FleetData, key: &str, truck: &str) -> Result<(), String> {
    if is_reserved_carryover_truck(data, key, truck) {
        return Err(format!(
            "{truck} is reserved for yesterday's Solo 2 carry-over."
        ));
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum Read {
    SpareChoices { date: String, row_index: usize },
    CopyTrucks { date: String },
    CopySpares { date: String },
    PreviewImportIssues { text: String },
}

async fn read(
    State(state): State<WebState>,
    headers: HeaderMap,
    Json(request): Json<Read>,
) -> WebResult<Json<Value>> {
    same_origin(&state, &headers)?;
    let store = state.service.workspace.lock().await;
    let workspace = store.as_ref().ok_or_else(ApiError::unauthorized)?;
    authenticate_web(workspace, &headers)?;
    let data = &workspace.snapshot.data;
    let rows = |date: &str, carry: bool| -> Result<Vec<AssignmentRow>, String> {
        let parsed = browser_date(date)?;
        let mut rows = data
            .days
            .get(date)
            .map(|d| d.rows.clone())
            .unwrap_or_default();
        if carry {
            rows.extend(
                previous_day_solo2_rows(data, parsed)
                    .into_iter()
                    .map(|e| e.row),
            );
        }
        Ok(rows)
    };
    let value = match request {
        Read::SpareChoices { date, row_index } => json!(spare_choices(
            row_index,
            &rows(&date, true)?,
            &data.fleet,
            &data.settings
        )),
        Read::CopyTrucks { date } => json!(format_copy_trucks(&rows(&date, false)?)),
        Read::CopySpares { date } => json!(format_spare_list(
            &data.fleet,
            &rows(&date, true)?,
            &data.settings
        )),
        Read::PreviewImportIssues { text } => {
            let (_, changes, reactivations, stats) =
                parse_issue_report_detailed(&text, &data.fleet, &data.settings, &HashSet::new())
                    .map_err(|e| e.to_string())?;
            json!({"reactivations":reactivations,"changes_count":changes.len(),"on_hold_count":stats.on_hold_count,
                "down_count":stats.down_count,"flagged_count":stats.flagged_count,"unknown_count":stats.unknown_count,"pinned_kept_count":stats.pinned_kept_count})
        }
    };
    Ok(Json(value))
}
