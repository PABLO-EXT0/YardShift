use std::fs;
use std::path::Path;
use std::time::Duration;

use chrono::NaiveDate;
use serde::Serialize;
use tauri::{AppHandle, State};
use yardshift_core::{
    can_reuse_pair, carryover_date_label, check_truck_eligibility, format_copy_trucks,
    format_spare_list, free_spares, import_legacy_v05_json, list_backups as core_list_backups,
    parse_issue_report_detailed, parse_sheet, plan_assignments_with_context,
    restore_backup as core_restore_backup, spare_choices as core_spare_choices,
    validate_issues_for_date, AssignmentRow, DaySchedule, DispatchSettings, FleetData,
    IssueSeverity, PasteMode, PendingReactivation, RowIssue, Truck, TruckStatus,
};
use yardshift_sync::server::HealthResponse;
use yardshift_sync::{MergeSummary, PairingOffer, PeerRecord, SyncClient};

use crate::state::{default_legacy_v05_path, has_legacy_v05_file, AppState};
use crate::updater::{self, UpdateInfo, UpdateInstallResult};

#[derive(Debug, Clone, Serialize)]
pub struct LoadStateResponse {
    pub data: FleetData,
    pub data_dir: String,
    pub platform: String,
    pub version: String,
    pub has_legacy_v05: bool,
    pub can_undo: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct DayViewCounts {
    pub total_rows: usize,
    pub assigned: usize,
    pub unassigned: usize,
    pub errors: usize,
    pub warnings: usize,
    pub spare_total: usize,
    pub spare_sleepers: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct DayViewResponse {
    pub date: String,
    pub rows: Vec<AssignmentRow>,
    pub carryover_rows: Vec<CarryoverRow>,
    pub issues: Vec<Vec<RowIssue>>,
    pub free_spares: Vec<String>,
    pub counts: DayViewCounts,
    pub can_undo: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct CarryoverRow {
    pub row: AssignmentRow,
    pub origin_date: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct SwapOrReplaceResult {
    pub applied: bool,
    pub needs_confirmation: bool,
    pub confirmation_kind: Option<String>,
    pub reason: Option<String>,
    pub message: String,
    pub day: DayViewResponse,
}

#[derive(Debug, Clone, Serialize)]
pub struct ImportIssuesResult {
    pub data: FleetData,
    pub changes: Vec<String>,
    pub can_undo: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct SyncStatusResponse {
    pub running: bool,
    pub device_id: String,
    pub device_name: String,
    pub endpoint_url: String,
    pub port: Option<u16>,
    pub tailscale_ip: Option<String>,
    pub peers: Vec<PeerRecord>,
    pub last_error: Option<String>,
    pub last_synced_at: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SyncNowResponse {
    pub summaries: Vec<(String, MergeSummary)>,
    pub data: FleetData,
    pub message: String,
}

fn validate_date(date: &str) -> Result<NaiveDate, String> {
    NaiveDate::parse_from_str(date.trim(), "%Y-%m-%d")
        .map_err(|_| format!("Invalid date '{date}'. Expected YYYY-MM-DD."))
}

fn recent_days_rows(data: &FleetData, date: NaiveDate, lookback: i64) -> Vec<Vec<AssignmentRow>> {
    (1..=lookback)
        .map(|offset| {
            let key = (date - chrono::Duration::days(offset))
                .format("%Y-%m-%d")
                .to_string();
            data.days
                .get(&key)
                .map(|d| d.rows.clone())
                .unwrap_or_default()
        })
        .collect()
}

fn is_solo_two(row: &AssignmentRow) -> bool {
    [row.route.as_str(), row.cycle.as_str()]
        .iter()
        .any(|value| {
            let lower = value.to_ascii_lowercase();
            let mut words = lower
                .split(|c: char| !c.is_ascii_alphanumeric())
                .filter(|word| !word.is_empty());
            let mut last = "";
            words.any(|word| {
                let matches = word == "solo2" || (last == "solo" && word == "2");
                last = word;
                matches
            })
        })
}

fn previous_day_solo2_rows(data: &FleetData, date: NaiveDate) -> Vec<CarryoverRow> {
    let today = data.days.get(&date.format("%Y-%m-%d").to_string());
    previous_day_solo2_starts(data, date)
        .into_iter()
        .filter(|entry| {
            !today.is_some_and(|day| {
                day.rows
                    .iter()
                    .any(|candidate| legacy_matches(candidate, entry, date))
            })
        })
        .collect()
}

fn legacy_matches(candidate: &AssignmentRow, entry: &CarryoverRow, date: NaiveDate) -> bool {
    candidate
        .name
        .trim()
        .eq_ignore_ascii_case(entry.row.name.trim())
        && candidate
            .truck
            .trim()
            .eq_ignore_ascii_case(entry.row.truck.trim())
        && carryover_date_label(&candidate.route, date).as_deref()
            == Some(
                (date - chrono::Duration::days(1))
                    .format("%-m/%-d")
                    .to_string()
                    .as_str(),
            )
}

fn previous_day_solo2_starts(data: &FleetData, date: NaiveDate) -> Vec<CarryoverRow> {
    let origin = date - chrono::Duration::days(1);
    let origin_key = origin.format("%Y-%m-%d").to_string();
    let Some(previous) = data.days.get(&origin_key) else {
        return Vec::new();
    };
    let mut result = Vec::new();
    for row in &previous.rows {
        if !is_solo_two(row) || !row.is_active() || row.truck.trim().is_empty() {
            continue;
        }
        // Historical/date-marked carryovers must not roll forward again.
        if carryover_date_label(&row.route, origin).is_some() {
            continue;
        }
        result.push(CarryoverRow {
            row: row.clone(),
            origin_date: origin_key.clone(),
        });
    }
    result
}

fn is_reserved_carryover_truck(data: &FleetData, date: &str, truck: &str) -> bool {
    let Ok(day) = validate_date(date) else {
        return false;
    };
    let key = truck.trim();
    !key.is_empty()
        && previous_day_solo2_starts(data, day)
            .iter()
            .any(|entry| entry.row.truck.trim().eq_ignore_ascii_case(key))
}

fn build_day_view(date: &str, data: &FleetData, can_undo: bool) -> DayViewResponse {
    let rows = data
        .days
        .get(date)
        .map(|d| d.rows.clone())
        .unwrap_or_default();
    let board_date = NaiveDate::parse_from_str(date, "%Y-%m-%d").ok();
    let carryover_rows = board_date
        .map(|d| previous_day_solo2_rows(data, d))
        .unwrap_or_default();
    let mut validation_rows = rows.clone();
    validation_rows.extend(carryover_rows.iter().map(|entry| {
        let mut row = entry.row.clone();
        // Tag the transient validation row so the existing validator identifies
        // duplicate carryovers and calculates sleeper reserve from all occupancy.
        if let Some(origin) = board_date.map(|d| d - chrono::Duration::days(1)) {
            row.route = format!("{} {}", row.route, origin.format("%-m/%-d"));
        }
        row
    }));
    let mut issues =
        validate_issues_for_date(&validation_rows, &data.fleet, &data.settings, board_date);
    issues.truncate(rows.len());
    let spares = free_spares(&validation_rows, &data.fleet);
    let spare_sleepers = spares
        .iter()
        .filter(|id| data.fleet.get(*id).map(|t| t.is_sleeper).unwrap_or(false))
        .count();

    let mut assigned = 0usize;
    let mut unassigned = 0usize;
    for r in &rows {
        if r.is_active() {
            if r.truck.trim().is_empty() {
                unassigned += 1;
            } else {
                assigned += 1;
            }
        }
    }

    let mut errors = 0usize;
    let mut warnings = 0usize;
    for row_issues in &issues {
        for issue in row_issues {
            match issue.severity {
                IssueSeverity::Error => errors += 1,
                IssueSeverity::Warning => warnings += 1,
                IssueSeverity::Info => {}
            }
        }
    }

    let counts = DayViewCounts {
        total_rows: rows.len(),
        assigned,
        unassigned,
        errors,
        warnings,
        spare_total: spares.len(),
        spare_sleepers,
    };

    DayViewResponse {
        date: date.to_string(),
        rows,
        carryover_rows,
        issues,
        free_spares: spares,
        counts,
        can_undo,
    }
}

fn touch_day(day: &mut DaySchedule, new_rev: u64) {
    day.updated_rev = new_rev;
    day.updated_at = chrono::Utc::now().to_rfc3339();
}

fn normalize_row(mut row: AssignmentRow, settings: &DispatchSettings) -> AssignmentRow {
    row.truck = row.truck.trim().to_uppercase();
    row.priority_tour = row.priority_tour || settings.is_priority_tour(&row.route);
    row
}

fn parse_mode(mode: &str) -> Result<PasteMode, String> {
    match mode.trim().to_ascii_lowercase().as_str() {
        "table" => Ok(PasteMode::Table),
        "names" => Ok(PasteMode::Names),
        "trucks" => Ok(PasteMode::Trucks),
        "refresh" => Ok(PasteMode::Refresh),
        other => Err(format!(
            "Unknown paste mode '{other}'. Expected table, names, trucks, or refresh."
        )),
    }
}

#[tauri::command]
pub fn load_state(app: AppHandle, state: State<'_, AppState>) -> Result<LoadStateResponse, String> {
    let inner = state.lock_inner()?;
    Ok(LoadStateResponse {
        data: inner.data.clone(),
        data_dir: state.data_dir.display().to_string(),
        platform: std::env::consts::OS.to_string(),
        version: app.package_info().version.to_string(),
        has_legacy_v05: inner.team.is_none() && has_legacy_v05_file(),
        can_undo: !inner.undo_stack.is_empty(),
    })
}

#[tauri::command]
pub fn get_day_view(state: State<'_, AppState>, date: String) -> Result<DayViewResponse, String> {
    validate_date(&date)?;
    let inner = state.lock_inner()?;
    Ok(build_day_view(
        date.trim(),
        &inner.data,
        !inner.undo_stack.is_empty(),
    ))
}

#[tauri::command]
pub async fn save_settings(
    state: State<'_, AppState>,
    settings: DispatchSettings,
) -> Result<FleetData, String> {
    let _mode = state.team_gate.lock().await;
    let latest = {
        let mut inner = state.lock_inner()?;
        crate::team::require_edit(&inner, true)?;
        AppState::push_undo(&mut inner);
        let device_id = inner.identity.device_id().to_string();
        inner.data.settings = settings;
        AppState::bump_revision(&mut inner.data, &device_id);
        state.persist_active(&mut inner)?;
        inner.data.clone()
    };
    state.sync_data_to_server(latest.clone()).await;
    Ok(latest)
}

#[tauri::command]
pub async fn add_assignment_row(
    state: State<'_, AppState>,
    date: String,
    row: AssignmentRow,
    insert_index: Option<usize>,
) -> Result<DayViewResponse, String> {
    let _mode = state.team_gate.lock().await;
    validate_date(&date)?;
    let date_key = date.trim().to_string();
    let (latest, view) = {
        let mut inner = state.lock_inner()?;
        crate::team::require_edit(&inner, false)?;
        let row = normalize_row(row, &inner.data.settings);
        if is_reserved_carryover_truck(&inner.data, &date_key, &row.truck) {
            return Err(format!(
                "{} is reserved for yesterday's Solo 2 carry-over.",
                row.truck
            ));
        }
        AppState::push_undo(&mut inner);
        let device_id = inner.identity.device_id().to_string();
        let new_rev = inner.data.revision.saturating_add(1);
        let day = inner.data.days.entry(date_key.clone()).or_default();
        let idx = insert_index.unwrap_or(day.rows.len()).min(day.rows.len());
        day.rows.insert(idx, row);
        touch_day(day, new_rev);
        AppState::bump_revision(&mut inner.data, &device_id);
        state.persist_active(&mut inner)?;
        let view = build_day_view(&date_key, &inner.data, !inner.undo_stack.is_empty());
        (inner.data.clone(), view)
    };
    state.sync_data_to_server(latest).await;
    Ok(view)
}

#[tauri::command]
pub async fn update_assignment_row(
    state: State<'_, AppState>,
    date: String,
    index: usize,
    row: AssignmentRow,
) -> Result<DayViewResponse, String> {
    let _mode = state.team_gate.lock().await;
    validate_date(&date)?;
    let date_key = date.trim().to_string();
    let (latest, view) = {
        let mut inner = state.lock_inner()?;
        crate::team::require_edit(&inner, false)?;
        let row_count = inner
            .data
            .days
            .get(&date_key)
            .map(|d| d.rows.len())
            .unwrap_or(0);
        if index >= row_count {
            return Err(format!("Row index {index} out of range (len {row_count})."));
        }
        let row = normalize_row(row, &inner.data.settings);
        let current_truck = inner
            .data
            .days
            .get(&date_key)
            .and_then(|d| d.rows.get(index))
            .map(|r| r.truck.trim().to_uppercase())
            .unwrap_or_default();
        if is_reserved_carryover_truck(&inner.data, &date_key, &row.truck)
            && !row.truck.trim().eq_ignore_ascii_case(&current_truck)
        {
            return Err(format!(
                "{} is reserved for yesterday's Solo 2 carry-over.",
                row.truck
            ));
        }
        AppState::push_undo(&mut inner);
        let device_id = inner.identity.device_id().to_string();
        let new_rev = inner.data.revision.saturating_add(1);
        if let Some(day) = inner.data.days.get_mut(&date_key) {
            day.rows[index] = row;
            touch_day(day, new_rev);
        }
        AppState::bump_revision(&mut inner.data, &device_id);
        state.persist_active(&mut inner)?;
        let view = build_day_view(&date_key, &inner.data, !inner.undo_stack.is_empty());
        (inner.data.clone(), view)
    };
    state.sync_data_to_server(latest).await;
    Ok(view)
}

#[tauri::command]
pub async fn delete_assignment_row(
    state: State<'_, AppState>,
    date: String,
    index: usize,
) -> Result<DayViewResponse, String> {
    let _mode = state.team_gate.lock().await;
    validate_date(&date)?;
    let date_key = date.trim().to_string();
    let (latest, view) = {
        let mut inner = state.lock_inner()?;
        crate::team::require_edit(&inner, false)?;
        let row_count = inner
            .data
            .days
            .get(&date_key)
            .map(|d| d.rows.len())
            .unwrap_or(0);
        if index >= row_count {
            return Err(format!("Row index {index} out of range (len {row_count})."));
        }
        AppState::push_undo(&mut inner);
        let device_id = inner.identity.device_id().to_string();
        let new_rev = inner.data.revision.saturating_add(1);
        if let Some(day) = inner.data.days.get_mut(&date_key) {
            day.rows.remove(index);
            touch_day(day, new_rev);
        }
        AppState::bump_revision(&mut inner.data, &device_id);
        state.persist_active(&mut inner)?;
        let view = build_day_view(&date_key, &inner.data, !inner.undo_stack.is_empty());
        (inner.data.clone(), view)
    };
    state.sync_data_to_server(latest).await;
    Ok(view)
}

#[tauri::command]
pub async fn set_rows_alert_muted(
    state: State<'_, AppState>,
    date: String,
    row_indices: Vec<usize>,
    muted: bool,
) -> Result<DayViewResponse, String> {
    let _mode = state.team_gate.lock().await;
    validate_date(&date)?;
    let date_key = date.trim().to_string();
    let (latest_opt, view) = {
        let mut inner = state.lock_inner()?;
        crate::team::require_edit(&inner, false)?;
        let row_count = inner
            .data
            .days
            .get(&date_key)
            .map(|d| d.rows.len())
            .unwrap_or(0);
        let valid_indices: Vec<usize> = row_indices
            .into_iter()
            .filter(|idx| *idx < row_count)
            .collect();
        let any_change = inner.data.days.get(&date_key).is_some_and(|d| {
            valid_indices
                .iter()
                .any(|&i| d.rows[i].alert_muted != muted)
        });
        if !any_change {
            let view = build_day_view(&date_key, &inner.data, !inner.undo_stack.is_empty());
            (None, view)
        } else {
            AppState::push_undo(&mut inner);
            let device_id = inner.identity.device_id().to_string();
            let new_rev = inner.data.revision.saturating_add(1);
            if let Some(day) = inner.data.days.get_mut(&date_key) {
                for idx in valid_indices {
                    day.rows[idx].alert_muted = muted;
                }
                touch_day(day, new_rev);
            }
            AppState::bump_revision(&mut inner.data, &device_id);
            state.persist_active(&mut inner)?;
            let view = build_day_view(&date_key, &inner.data, !inner.undo_stack.is_empty());
            (Some(inner.data.clone()), view)
        }
    };
    if let Some(latest) = latest_opt {
        state.sync_data_to_server(latest).await;
    }
    Ok(view)
}

#[tauri::command]
pub async fn write_clipboard_text(app: AppHandle, text: String) -> Result<(), String> {
    use tauri_plugin_clipboard_manager::ClipboardExt;
    tauri::async_runtime::spawn_blocking(move || {
        app.clipboard().write_text(text).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("Clipboard task failed: {e}"))?
}

fn move_row<T>(rows: &mut Vec<T>, from: usize, to: usize) -> Result<(), String> {
    let len = rows.len();
    if from >= len {
        return Err(format!("Row index {from} out of range (len {len})."));
    }
    if to >= len {
        return Err(format!("Row index {to} out of range (len {len})."));
    }
    let item = rows.remove(from);
    rows.insert(to, item);
    Ok(())
}

#[tauri::command]
pub async fn reorder_assignment_row(
    state: State<'_, AppState>,
    date: String,
    from_index: usize,
    to_index: usize,
) -> Result<FleetData, String> {
    let _mode = state.team_gate.lock().await;
    validate_date(&date)?;
    let date_key = date.trim().to_string();
    let latest = {
        let mut inner = state.lock_inner()?;
        crate::team::require_edit(&inner, false)?;
        if from_index == to_index {
            return Ok(inner.data.clone());
        }
        let row_count = inner
            .data
            .days
            .get(&date_key)
            .map(|d| d.rows.len())
            .unwrap_or(0);
        if from_index >= row_count || to_index >= row_count {
            return Err(format!("Row index out of range (len {row_count})."));
        }
        AppState::push_undo(&mut inner);
        let device_id = inner.identity.device_id().to_string();
        let new_rev = inner.data.revision.saturating_add(1);
        if let Some(day) = inner.data.days.get_mut(&date_key) {
            move_row(&mut day.rows, from_index, to_index)?;
            touch_day(day, new_rev);
        }
        AppState::bump_revision(&mut inner.data, &device_id);
        state.persist_active(&mut inner)?;
        inner.data.clone()
    };
    state.sync_data_to_server(latest.clone()).await;
    Ok(latest)
}

#[cfg(test)]
mod reorder_tests {
    use super::move_row;

    #[test]
    fn moves_forward_and_back() {
        let mut v = vec![1, 2, 3, 4];
        move_row(&mut v, 0, 2).unwrap();
        assert_eq!(v, [2, 3, 1, 4]);
        move_row(&mut v, 3, 0).unwrap();
        assert_eq!(v, [4, 2, 3, 1]);
    }

    #[test]
    fn rejects_out_of_range() {
        let mut v = vec![1, 2];
        assert!(move_row(&mut v, 2, 0).is_err());
        assert!(move_row(&mut v, 0, 2).is_err());
        assert_eq!(v, [1, 2]);
    }
}

#[tauri::command]
pub async fn swap_or_replace(
    state: State<'_, AppState>,
    date: String,
    target_row_index: usize,
    unit_id: String,
    source_row_index: Option<usize>,
    allow_exception: bool,
) -> Result<SwapOrReplaceResult, String> {
    let _mode = state.team_gate.lock().await;
    validate_date(&date)?;
    let date_key = date.trim().to_string();
    let normalized_unit = unit_id.trim().to_uppercase();

    let result = {
        let mut inner = state.lock_inner()?;
        crate::team::require_edit(&inner, false)?;
        let Some(day_ref) = inner.data.days.get(&date_key) else {
            return Err(format!("No schedule found for {date_key}."));
        };
        if target_row_index >= day_ref.rows.len() {
            return Err(format!("Target row index {target_row_index} out of range."));
        }
        if let Some(src_idx) = source_row_index {
            if src_idx >= day_ref.rows.len() {
                return Err(format!("Source row index {src_idx} out of range."));
            }
        }

        let target_row = day_ref.rows[target_row_index].clone();
        let current_target_unit = target_row.truck.trim().to_uppercase();

        if source_row_index.is_some_and(|src| src != target_row_index)
            && normalized_unit != current_target_unit
            && is_reserved_carryover_truck(&inner.data, &date_key, &current_target_unit)
        {
            return Err(format!(
                "{current_target_unit} is reserved for yesterday's Solo 2 carry-over."
            ));
        }
        if !normalized_unit.is_empty() {
            if !inner.data.fleet.contains_key(&normalized_unit) {
                return Err(format!("{normalized_unit}: Unknown truck"));
            }
            if normalized_unit != current_target_unit
                && is_reserved_carryover_truck(&inner.data, &date_key, &normalized_unit)
            {
                return Err(format!(
                    "{normalized_unit} is reserved for yesterday's Solo 2 carry-over."
                ));
            }

            if !allow_exception {
                if let Some(issue) = check_truck_eligibility(
                    &target_row,
                    &normalized_unit,
                    &inner.data.fleet,
                    &inner.data.settings,
                    false,
                ) {
                    if issue.code == "sleeper_required" {
                        let view =
                            build_day_view(&date_key, &inner.data, !inner.undo_stack.is_empty());
                        return Ok(SwapOrReplaceResult {
                            applied: false,
                            needs_confirmation: true,
                            confirmation_kind: Some("priority_day_cab_exception".to_string()),
                            reason: Some(issue.message.clone()),
                            message: format!(
                                "{normalized_unit} is a day cab on a {} row. Confirm to allow this exception.",
                                inner.data.settings.priority_tour_label
                            ),
                            day: view,
                        });
                    } else {
                        return Err(format!("{normalized_unit}: {}", issue.message));
                    }
                }
            }

            // Check duplicate assignment when not swapping out the same source row.
            let dup_indices: Vec<usize> = day_ref
                .rows
                .iter()
                .enumerate()
                .filter(|(idx, r)| {
                    *idx != target_row_index
                        && Some(*idx) != source_row_index
                        && r.truck.trim().eq_ignore_ascii_case(&normalized_unit)
                })
                .map(|(idx, _)| idx)
                .collect();

            if !dup_indices.is_empty() && !allow_exception {
                let reuse_ok = dup_indices.len() == 1
                    && can_reuse_pair(
                        &day_ref.rows[dup_indices[0]],
                        &target_row,
                        &inner.data.settings,
                    );
                let kind = if reuse_ok {
                    "duplicate_reuse_window"
                } else {
                    "duplicate_unit"
                };
                let reason = if reuse_ok {
                    "Unit is already assigned in a compatible reuse window."
                } else {
                    "Unit is already assigned to another row."
                };
                let view = build_day_view(&date_key, &inner.data, !inner.undo_stack.is_empty());
                return Ok(SwapOrReplaceResult {
                    applied: false,
                    needs_confirmation: true,
                    confirmation_kind: Some(kind.to_string()),
                    reason: Some(reason.to_string()),
                    message: format!(
                        "{normalized_unit} is already assigned on row {}. Confirm to duplicate.",
                        dup_indices[0] + 1
                    ),
                    day: view,
                });
            }
        }

        AppState::push_undo(&mut inner);
        let device_id = inner.identity.device_id().to_string();
        let new_rev = inner.data.revision.saturating_add(1);
        let settings_clone = inner.data.settings.clone();
        let fleet_clone = inner.data.fleet.clone();

        if let Some(day) = inner.data.days.get_mut(&date_key) {
            day.rows[target_row_index].truck = normalized_unit.clone();
            if let Some(src_idx) = source_row_index {
                if src_idx != target_row_index {
                    day.rows[src_idx].truck = current_target_unit;
                    day.rows[src_idx].exception_stamp.clear();
                }
            }
            if allow_exception
                && !normalized_unit.is_empty()
                && check_truck_eligibility(
                    &day.rows[target_row_index],
                    &normalized_unit,
                    &fleet_clone,
                    &settings_clone,
                    false,
                )
                .is_some_and(|i| i.code == "sleeper_required")
            {
                day.rows[target_row_index].exception_stamp = day.rows[target_row_index].stamp();
            } else {
                day.rows[target_row_index].exception_stamp.clear();
            }
            touch_day(day, new_rev);
        }

        AppState::bump_revision(&mut inner.data, &device_id);
        state.persist_active(&mut inner)?;
        let view = build_day_view(&date_key, &inner.data, !inner.undo_stack.is_empty());
        (
            inner.data.clone(),
            SwapOrReplaceResult {
                applied: true,
                needs_confirmation: false,
                confirmation_kind: None,
                reason: None,
                message: if source_row_index.is_some() {
                    "Rows swapped.".to_string()
                } else if normalized_unit.is_empty() {
                    "Unassigned truck.".to_string()
                } else if allow_exception {
                    format!("Force-assigned {normalized_unit}.")
                } else {
                    format!("Assigned {normalized_unit}.")
                },
                day: view,
            },
        )
    };

    state.sync_data_to_server(result.0).await;
    Ok(result.1)
}

#[tauri::command]
pub fn spare_choices(
    state: State<'_, AppState>,
    date: String,
    row_index: usize,
) -> Result<Vec<String>, String> {
    validate_date(&date)?;
    let inner = state.lock_inner()?;
    let rows = inner
        .data
        .days
        .get(date.trim())
        .map(|d| d.rows.clone())
        .unwrap_or_default();
    let date = validate_date(&date)?;
    let mut rows = rows;
    rows.extend(
        previous_day_solo2_rows(&inner.data, date)
            .into_iter()
            .map(|entry| entry.row),
    );
    Ok(core_spare_choices(
        row_index,
        &rows,
        &inner.data.fleet,
        &inner.data.settings,
    ))
}

#[tauri::command]
pub async fn auto_assign(
    state: State<'_, AppState>,
    date: String,
    fill_gaps: bool,
) -> Result<DayViewResponse, String> {
    let _mode = state.team_gate.lock().await;
    let parsed_date = validate_date(&date)?;
    let date_key = date.trim().to_string();
    let (latest, view) = {
        let mut inner = state.lock_inner()?;
        crate::team::require_edit(&inner, false)?;
        let existing = inner
            .data
            .days
            .get(&date_key)
            .map(|d| d.rows.clone())
            .unwrap_or_default();
        if existing.is_empty() {
            return Err(format!("No rows to assign for {date_key}."));
        }
        let recent = recent_days_rows(&inner.data, parsed_date, 3);
        let recent_refs: Vec<&[AssignmentRow]> = recent.iter().map(Vec::as_slice).collect();
        let carryovers = previous_day_solo2_rows(&inner.data, parsed_date);
        let mut planning_rows = existing.clone();
        planning_rows.extend(carryovers.iter().map(|entry| {
            let mut row = entry.row.clone();
            row.locked = true;
            row
        }));
        let assigned = plan_assignments_with_context(
            &planning_rows,
            &inner.data.fleet,
            &recent_refs,
            &inner.data.settings,
            fill_gaps,
            Some(parsed_date),
        );

        AppState::push_undo(&mut inner);
        let device_id = inner.identity.device_id().to_string();
        let new_rev = inner.data.revision.saturating_add(1);
        let day = inner.data.days.entry(date_key.clone()).or_default();
        day.rows = assigned.into_iter().take(existing.len()).collect();
        touch_day(day, new_rev);
        AppState::bump_revision(&mut inner.data, &device_id);
        state.persist_active(&mut inner)?;
        let view = build_day_view(&date_key, &inner.data, !inner.undo_stack.is_empty());
        (inner.data.clone(), view)
    };
    state.sync_data_to_server(latest).await;
    Ok(view)
}

#[tauri::command]
pub async fn parse_and_apply_sheet(
    state: State<'_, AppState>,
    date: String,
    text: String,
    mode: String,
) -> Result<DayViewResponse, String> {
    let _mode = state.team_gate.lock().await;
    validate_date(&date)?;
    let paste_mode = parse_mode(&mode)?;
    let date_key = date.trim().to_string();
    let (latest, view) = {
        let mut inner = state.lock_inner()?;
        crate::team::require_edit(&inner, false)?;
        let existing = inner
            .data
            .days
            .get(&date_key)
            .map(|d| d.rows.clone())
            .unwrap_or_default();
        let parsed = parse_sheet(&text, paste_mode, &existing, &inner.data.settings)
            .map_err(|e| e.to_string())?;
        let board_date = validate_date(&date_key)?;
        let reserved = previous_day_solo2_starts(&inner.data, board_date);
        if parsed.iter().any(|row| {
            reserved.iter().any(|entry| {
                row.truck
                    .trim()
                    .eq_ignore_ascii_case(entry.row.truck.trim())
                    && !legacy_matches(row, entry, board_date)
            })
        }) {
            return Err("Paste includes a truck still reserved for yesterday's Solo 2 carry-over. Remove or replace that truck and paste again.".into());
        }

        AppState::push_undo(&mut inner);
        let device_id = inner.identity.device_id().to_string();
        let new_rev = inner.data.revision.saturating_add(1);
        let day = inner.data.days.entry(date_key.clone()).or_default();
        day.rows = parsed;
        touch_day(day, new_rev);
        AppState::bump_revision(&mut inner.data, &device_id);
        state.persist_active(&mut inner)?;
        let view = build_day_view(&date_key, &inner.data, !inner.undo_stack.is_empty());
        (inner.data.clone(), view)
    };
    state.sync_data_to_server(latest).await;
    Ok(view)
}

#[derive(Debug, Clone, Serialize)]
pub struct PreviewImportIssuesResult {
    pub reactivations: Vec<PendingReactivation>,
    pub changes_count: usize,
    pub on_hold_count: usize,
    pub down_count: usize,
    pub flagged_count: usize,
    pub unknown_count: usize,
    pub pinned_kept_count: usize,
}

#[tauri::command]
pub fn preview_import_issues(
    state: State<'_, AppState>,
    text: String,
) -> Result<PreviewImportIssuesResult, String> {
    let inner = state.lock_inner()?;
    let (_, changes, reactivations, counts) = parse_issue_report_detailed(
        &text,
        &inner.data.fleet,
        &inner.data.settings,
        &std::collections::HashSet::new(),
    )
    .map_err(|e| e.to_string())?;
    Ok(PreviewImportIssuesResult {
        reactivations,
        changes_count: changes.len(),
        on_hold_count: counts.on_hold_count,
        down_count: counts.down_count,
        flagged_count: counts.flagged_count,
        unknown_count: counts.unknown_count,
        pinned_kept_count: counts.pinned_kept_count,
    })
}

#[tauri::command]
pub async fn import_issues(
    state: State<'_, AppState>,
    text: String,
    keep_blocked_ids: Option<Vec<String>>,
    pin_blocked_ids: Option<Vec<String>>,
) -> Result<ImportIssuesResult, String> {
    let _mode = state.team_gate.lock().await;
    let pin_blocked: std::collections::HashSet<String> = pin_blocked_ids
        .unwrap_or_default()
        .iter()
        .map(|id| id.trim().to_uppercase())
        .filter(|id| !id.is_empty())
        .collect();
    let mut keep_blocked: std::collections::HashSet<String> = keep_blocked_ids
        .unwrap_or_default()
        .iter()
        .map(|id| id.trim().to_uppercase())
        .filter(|id| !id.is_empty())
        .collect();
    keep_blocked.extend(pin_blocked.iter().cloned());
    let (latest, changes, can_undo) = {
        let mut inner = state.lock_inner()?;
        crate::team::require_edit(&inner, false)?;
        let (updated_fleet, changes, _, _) = parse_issue_report_detailed(
            &text,
            &inner.data.fleet,
            &inner.data.settings,
            &keep_blocked,
        )
        .map_err(|e| e.to_string())?;

        AppState::push_undo(&mut inner);
        let device_id = inner.identity.device_id().to_string();
        let new_rev = inner.data.revision.saturating_add(1);

        let mut fleet = updated_fleet;
        for id in &pin_blocked {
            if let Some(truck) = fleet.get_mut(id) {
                truck.pinned_status = true;
            }
        }
        for (id, truck) in fleet.iter_mut() {
            let changed = inner
                .data
                .fleet
                .get(id)
                .map(|old| old != truck)
                .unwrap_or(true);
            if changed {
                truck.updated_rev = new_rev;
            }
        }
        inner.data.fleet = fleet;
        inner.data.issues_updated_at = chrono::Utc::now().to_rfc3339();
        AppState::bump_revision(&mut inner.data, &device_id);
        state.persist_active(&mut inner)?;
        (inner.data.clone(), changes, !inner.undo_stack.is_empty())
    };
    state.sync_data_to_server(latest.clone()).await;
    Ok(ImportIssuesResult {
        data: latest,
        changes,
        can_undo,
    })
}

#[tauri::command]
pub async fn upsert_truck(
    state: State<'_, AppState>,
    mut truck: Truck,
) -> Result<FleetData, String> {
    let _mode = state.team_gate.lock().await;
    let id = truck.id.trim().to_uppercase();
    if id.is_empty() {
        return Err("Truck ID cannot be empty.".to_string());
    }
    truck.id = id.clone();
    truck.make = truck.make.trim().to_string();

    let latest = {
        let mut inner = state.lock_inner()?;
        crate::team::require_edit(&inner, false)?;
        AppState::push_undo(&mut inner);
        let device_id = inner.identity.device_id().to_string();
        let new_rev = inner.data.revision.saturating_add(1);
        truck.updated_rev = new_rev;
        inner.data.fleet.insert(id, truck);
        AppState::bump_revision(&mut inner.data, &device_id);
        state.persist_active(&mut inner)?;
        inner.data.clone()
    };
    state.sync_data_to_server(latest.clone()).await;
    Ok(latest)
}

#[tauri::command]
pub async fn bulk_add_trucks(
    state: State<'_, AppState>,
    trucks: Vec<Truck>,
) -> Result<FleetData, String> {
    let _mode = state.team_gate.lock().await;
    if trucks.is_empty() {
        return Err("No trucks provided.".to_string());
    }
    let latest = {
        let mut inner = state.lock_inner()?;
        crate::team::require_edit(&inner, false)?;
        AppState::push_undo(&mut inner);
        let device_id = inner.identity.device_id().to_string();
        let new_rev = inner.data.revision.saturating_add(1);
        for mut truck in trucks {
            let id = truck.id.trim().to_uppercase();
            if id.is_empty() {
                continue;
            }
            truck.id = id.clone();
            truck.make = truck.make.trim().to_string();
            truck.updated_rev = new_rev;
            inner.data.fleet.insert(id, truck);
        }
        AppState::bump_revision(&mut inner.data, &device_id);
        state.persist_active(&mut inner)?;
        inner.data.clone()
    };
    state.sync_data_to_server(latest.clone()).await;
    Ok(latest)
}

#[tauri::command]
pub async fn bulk_set_truck_status(
    state: State<'_, AppState>,
    ids: Vec<String>,
    status: TruckStatus,
    note: String,
) -> Result<FleetData, String> {
    let _mode = state.team_gate.lock().await;
    if ids.is_empty() {
        return Err("Select at least one truck.".to_string());
    }
    let latest = {
        let mut inner = state.lock_inner()?;
        crate::team::require_edit(&inner, false)?;
        AppState::push_undo(&mut inner);
        let device_id = inner.identity.device_id().to_string();
        let new_rev = inner.data.revision.saturating_add(1);
        for raw_id in ids {
            let id = raw_id.trim().to_uppercase();
            if let Some(truck) = inner.data.fleet.get_mut(&id) {
                truck.status = status;
                truck.note = note.trim().to_string();
                truck.updated_rev = new_rev;
            }
        }
        AppState::bump_revision(&mut inner.data, &device_id);
        state.persist_active(&mut inner)?;
        inner.data.clone()
    };
    state.sync_data_to_server(latest.clone()).await;
    Ok(latest)
}

#[tauri::command]
pub async fn delete_truck(state: State<'_, AppState>, id: String) -> Result<FleetData, String> {
    let _mode = state.team_gate.lock().await;
    let key = id.trim().to_uppercase();
    let latest = {
        let mut inner = state.lock_inner()?;
        crate::team::require_edit(&inner, false)?;
        if !inner.data.fleet.contains_key(&key) {
            return Err(format!("Truck '{key}' not found."));
        }
        AppState::push_undo(&mut inner);
        let device_id = inner.identity.device_id().to_string();
        inner.data.fleet.remove(&key);
        AppState::bump_revision(&mut inner.data, &device_id);
        state.persist_active(&mut inner)?;
        inner.data.clone()
    };
    state.sync_data_to_server(latest.clone()).await;
    Ok(latest)
}

#[tauri::command]
pub fn copy_trucks(state: State<'_, AppState>, date: String) -> Result<String, String> {
    validate_date(&date)?;
    let inner = state.lock_inner()?;
    let rows = inner
        .data
        .days
        .get(date.trim())
        .map(|d| d.rows.as_slice())
        .unwrap_or(&[]);
    Ok(format_copy_trucks(rows))
}

#[tauri::command]
pub fn copy_spares(state: State<'_, AppState>, date: String) -> Result<String, String> {
    let parsed_date = validate_date(&date)?;
    let inner = state.lock_inner()?;
    let mut rows = inner
        .data
        .days
        .get(date.trim())
        .map(|d| d.rows.clone())
        .unwrap_or_default();
    rows.extend(
        previous_day_solo2_rows(&inner.data, parsed_date)
            .into_iter()
            .map(|entry| entry.row),
    );
    Ok(format_spare_list(
        &inner.data.fleet,
        &rows,
        &inner.data.settings,
    ))
}

#[tauri::command]
pub async fn undo(state: State<'_, AppState>) -> Result<LoadStateResponse, String> {
    let _mode = state.team_gate.lock().await;
    let (latest, can_undo) = {
        let mut inner = state.lock_inner()?;
        crate::team::require_edit(&inner, false)?;
        let Some(prev) = inner.undo_stack.pop() else {
            return Err("Nothing to undo.".to_string());
        };
        inner.data = prev;
        let device_id = inner.identity.device_id().to_string();
        AppState::bump_revision(&mut inner.data, &device_id);
        state.persist_active(&mut inner)?;
        (inner.data.clone(), !inner.undo_stack.is_empty())
    };
    state.sync_data_to_server(latest.clone()).await;
    Ok(LoadStateResponse {
        data: latest,
        data_dir: state.data_dir.display().to_string(),
        platform: std::env::consts::OS.to_string(),
        version: env!("CARGO_PKG_VERSION").to_string(),
        has_legacy_v05: !state.is_team() && has_legacy_v05_file(),
        can_undo,
    })
}

#[tauri::command]
pub fn list_backups(state: State<'_, AppState>) -> Result<Vec<String>, String> {
    if state.is_team() {
        return Ok(Vec::new());
    }
    core_list_backups(&state.data_path).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn restore_backup(state: State<'_, AppState>, name: String) -> Result<FleetData, String> {
    let _mode = state.team_gate.lock().await;
    crate::team::require_local(&*state.lock_inner()?)?;
    let latest = {
        let mut inner = state.lock_inner()?;
        AppState::push_undo(&mut inner);
        let restored =
            core_restore_backup(&state.data_path, name.trim()).map_err(|e| e.to_string())?;
        inner.data = restored;
        inner.data.clone()
    };
    state.sync_data_to_server(latest.clone()).await;
    Ok(latest)
}

/// Strictly read-only import from a legacy v0.5 JSON string or file path.
/// If `json_or_path` is `None`, reads `~/.local/share/yardshift/fleet.json` without modifying it.
#[tauri::command]
pub async fn import_legacy_v05(
    state: State<'_, AppState>,
    json_or_path: Option<String>,
) -> Result<FleetData, String> {
    let _mode = state.team_gate.lock().await;
    crate::team::require_local(&*state.lock_inner()?)?;
    let raw_json = match json_or_path {
        Some(input) if input.trim_start().starts_with('{') => input,
        Some(path_str) => {
            let path = Path::new(path_str.trim());
            fs::read_to_string(path)
                .map_err(|e| format!("Failed to read '{}': {e}", path.display()))?
        }
        None => {
            let path = default_legacy_v05_path()
                .ok_or_else(|| "Could not locate legacy v0.5 fleet.json path.".to_string())?;
            fs::read_to_string(&path)
                .map_err(|e| format!("Failed to read legacy '{}': {e}", path.display()))?
        }
    };

    let mut imported = import_legacy_v05_json(&raw_json).map_err(|e| e.to_string())?;

    let latest = {
        let mut inner = state.lock_inner()?;
        AppState::push_undo(&mut inner);
        let device_id = inner.identity.device_id().to_string();
        let next_rev = inner.data.revision.max(imported.revision).saturating_add(1);
        imported.revision = next_rev;
        imported.updated_by = device_id;
        imported.updated_at = chrono::Utc::now().to_rfc3339();
        state.persist_data(&mut imported)?;
        inner.data = imported;
        inner.data.clone()
    };

    state.sync_data_to_server(latest.clone()).await;
    Ok(latest)
}

fn unreachable_endpoint_message(candidates: &[String]) -> String {
    format!(
        "Could not reach the other device (tried {}). Make sure both devices are on the same Wi-Fi, YardShift is open on the other device, and if using Mullvad VPN, turn on 'Local network sharing' in Mullvad Settings (or pause VPN).",
        candidates.join(", ")
    )
}

/// Concurrently probe `GET <url>/health` across all candidate endpoints and return
/// the first one responding `200 OK` with `HealthResponse.app == "yardshift"`.
pub async fn pick_reachable_endpoint(candidates: &[String], timeout: Duration) -> Option<String> {
    let client = reqwest::Client::builder().timeout(timeout).build().ok()?;
    let mut set = tokio::task::JoinSet::new();

    for raw in candidates {
        let url = raw.trim().trim_end_matches('/').to_string();
        if url.is_empty() {
            continue;
        }
        let client = client.clone();
        set.spawn(async move {
            let health_url = format!("{url}/health");
            let resp = client.get(&health_url).send().await.ok()?;
            if !resp.status().is_success() {
                return None;
            }
            let bytes = resp.bytes().await.ok()?;
            let health: HealthResponse = serde_json::from_slice(&bytes).ok()?;
            if health.app == "yardshift" {
                Some(url)
            } else {
                None
            }
        });
    }

    while let Some(res) = set.join_next().await {
        if let Ok(Some(winner)) = res {
            set.abort_all();
            return Some(winner);
        }
    }
    None
}

#[tauri::command]
pub async fn sync_start_pairing(
    state: State<'_, AppState>,
    tailscale_hint: Option<String>,
) -> Result<PairingOffer, String> {
    let _mode = state.team_gate.lock().await;
    crate::team::require_local(&*state.lock_inner()?)?;
    let port = {
        let meta = state.lock_sync_meta()?;
        meta.local_port.unwrap_or(yardshift_sync::DEFAULT_SYNC_PORT)
    };
    let (detected_primary, detected_ts, detected_alts) = crate::detect_reachable_endpoints(port);
    {
        let mut meta = state.lock_sync_meta()?;
        meta.endpoint_url = detected_primary.clone();
        meta.tailscale_ip = detected_ts.clone();
    }

    let trimmed_hint = tailscale_hint
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let (endpoint_url, alt_endpoints) = if let Some(ref ts) = trimmed_hint {
        let hint_url = if ts.starts_with("http://") || ts.starts_with("https://") {
            ts.trim_end_matches('/').to_string()
        } else {
            format!("http://{ts}:{port}")
        };
        let mut alts = Vec::new();
        for u in std::iter::once(detected_primary).chain(detected_alts) {
            if u != hint_url && !alts.contains(&u) {
                alts.push(u);
            }
        }
        (hint_url, alts)
    } else {
        (detected_primary, detected_alts)
    };

    let offer_hint = trimmed_hint.or(detected_ts);
    let session = {
        let mut inner = state.lock_inner()?;
        let session = yardshift_sync::PairingSession::new(
            &inner.identity,
            state.device_name.clone(),
            endpoint_url,
            offer_hint,
        )
        .with_alt_endpoints(alt_endpoints);
        inner.pairing = Some(session.clone());
        session
    };

    let offer = session.offer().clone();
    state.install_pairing_on_server(session).await;
    Ok(offer)
}

#[tauri::command]
pub async fn sync_pair_with_offer(
    state: State<'_, AppState>,
    endpoint_url: String,
    alt_endpoints: Option<Vec<String>>,
    token: String,
    device_name: String,
    expected_pubkey_b64: Option<String>,
    confirm_code_6digit: Option<String>,
) -> Result<PeerRecord, String> {
    let _mode = state.team_gate.lock().await;
    crate::team::require_local(&*state.lock_inner()?)?;
    let expected_pubkey = expected_pubkey_b64
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            "Pairing offer is missing host public key (expected_pubkey_b64)".to_string()
        })?;
    let confirm_code = confirm_code_6digit
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let mut candidates: Vec<String> = Vec::new();
    for raw in std::iter::once(endpoint_url.as_str()).chain(
        alt_endpoints
            .as_deref()
            .unwrap_or(&[])
            .iter()
            .map(String::as_str),
    ) {
        let trimmed = raw.trim().trim_end_matches('/').to_string();
        if !trimmed.is_empty() && !candidates.contains(&trimmed) {
            candidates.push(trimmed);
        }
    }

    if candidates.is_empty() {
        return Err("Pairing offer is missing endpoint_url".to_string());
    }

    let Some(winning_url) = pick_reachable_endpoint(&candidates, Duration::from_secs(4)).await
    else {
        let msg = unreachable_endpoint_message(&candidates);
        if let Ok(mut meta) = state.lock_sync_meta() {
            meta.last_error = Some(msg.clone());
        }
        return Err(msg);
    };

    let (identity, local_endpoint, mut peers) = {
        let inner = state.lock_inner()?;
        let meta = state.lock_sync_meta()?;
        (
            inner.identity.clone(),
            meta.endpoint_url.clone(),
            inner.peers.clone(),
        )
    };

    let label = if device_name.trim().is_empty() {
        state.device_name.clone()
    } else {
        device_name.trim().to_string()
    };

    let client = SyncClient::new(identity, label, local_endpoint);
    let record = client
        .pair_with_offer(
            &winning_url,
            token.trim(),
            confirm_code,
            expected_pubkey,
            &mut peers,
        )
        .await
        .map_err(|e| {
            let raw = e.to_string();
            let msg = if raw.contains("error sending request")
                || raw.contains("timed out")
                || raw.contains("Connection refused")
                || raw.contains("connect")
            {
                unreachable_endpoint_message(&candidates)
            } else {
                raw
            };
            if let Ok(mut meta) = state.lock_sync_meta() {
                meta.last_error = Some(msg.clone());
            }
            msg
        })?;

    {
        let _ = peers.save();
        let mut inner = state.lock_inner()?;
        inner.peers = peers.clone();
    }
    state.sync_peers_to_server(peers).await;

    if let Ok(mut meta) = state.lock_sync_meta() {
        meta.last_error = None;
    }

    // Reset last_pushed_rev so the newly paired devices immediately exchange state.
    state
        .last_pushed_rev
        .store(0, std::sync::atomic::Ordering::Relaxed);
    state.request_auto_sync();

    Ok(record)
}

pub async fn sync_all_peers_internal(
    state: &AppState,
    peer_id: Option<&str>,
    timeout_secs: u64,
) -> Result<SyncNowResponse, String> {
    state.refresh_peers_from_server().await;
    let (identity, local_endpoint, targets, initial_data) = {
        let inner = state.lock_inner()?;
        crate::team::require_local(&inner)?;
        let meta = state.lock_sync_meta()?;
        let targets: Vec<PeerRecord> = match peer_id.map(str::trim).filter(|s| !s.is_empty()) {
            Some(id) => match inner.peers.get(id) {
                Some(peer) => vec![peer.clone()],
                None => return Err(format!("Paired peer '{id}' not found.")),
            },
            None => inner.peers.list(),
        };
        (
            inner.identity.clone(),
            meta.endpoint_url.clone(),
            targets,
            inner.data.clone(),
        )
    };

    if targets.is_empty() {
        return Err("No paired devices to sync with.".to_string());
    }

    let client = SyncClient::new(identity, state.device_name.clone(), local_endpoint);
    let mut current_data = initial_data.clone();
    let mut summaries = Vec::new();
    let mut backed_up = false;
    let mut any_ok = false;
    let mut last_err: Option<String> = None;

    for peer in targets {
        let sync_res = tokio::time::timeout(
            Duration::from_secs(timeout_secs),
            client.sync_once(&peer, &current_data),
        )
        .await;

        let (merged, summary) = match sync_res {
            Ok(Ok(pair)) => pair,
            Ok(Err(e)) => {
                let err_str = e.to_string();
                if let Ok(mut meta) = state.lock_sync_meta() {
                    meta.last_error = Some(err_str.clone());
                }
                last_err = Some(format!("Sync with {} failed: {err_str}", peer.name));
                continue;
            }
            Err(_) => {
                let err_str = format!("timed out after {timeout_secs}s");
                if let Ok(mut meta) = state.lock_sync_meta() {
                    meta.last_error = Some(err_str.clone());
                }
                last_err = Some(format!("Sync with {} failed: {err_str}", peer.name));
                continue;
            }
        };

        any_ok = true;
        if summary.changed {
            if !backed_up {
                // Always save an automatic rolling backup before applying any remote merge.
                let inner = state.lock_inner()?;
                crate::team::require_local(&inner)?;
                state.backup_before_sync(&initial_data)?;
                backed_up = true;
            }
            current_data = merged;
        }

        let now_rfc3339 = chrono::Utc::now().to_rfc3339();
        {
            let mut inner = state.lock_inner()?;
            let _ = inner
                .peers
                .touch_synced(&peer.device_id, now_rfc3339.clone());
            let _ = inner.peers.save();
        }
        if let Ok(mut meta) = state.lock_sync_meta() {
            meta.last_synced_at = Some(now_rfc3339);
            meta.last_error = None;
        }

        summaries.push((peer.device_id, summary));
    }

    if !any_ok {
        return Err(last_err.unwrap_or_else(|| "Sync failed.".to_string()));
    }

    let any_changed = summaries.iter().any(|(_, s)| s.changed);
    if any_changed {
        let latest_peers = {
            let mut inner = state.lock_inner()?;
            crate::team::require_local(&inner)?;
            AppState::push_undo(&mut inner);
            state.persist_data(&mut current_data)?;
            inner.data = current_data.clone();
            inner.peers.clone()
        };
        state.sync_data_to_server_quiet(current_data.clone()).await;
        state.sync_peers_to_server(latest_peers).await;
    } else {
        let latest_peers = state.lock_inner().ok().map(|inner| inner.peers.clone());
        if let Some(peers) = latest_peers {
            state.sync_peers_to_server(peers).await;
        }
    }

    state
        .last_pushed_rev
        .store(current_data.revision, std::sync::atomic::Ordering::Relaxed);

    let message = if any_changed {
        "Synced and merged remote changes (pre-sync backup saved).".to_string()
    } else {
        "Already up to date with paired device(s).".to_string()
    };

    Ok(SyncNowResponse {
        summaries,
        data: current_data,
        message,
    })
}

#[tauri::command]
pub async fn sync_now(
    state: State<'_, AppState>,
    peer_id: Option<String>,
) -> Result<SyncNowResponse, String> {
    sync_all_peers_internal(&state, peer_id.as_deref(), 35).await
}

#[tauri::command]
pub async fn sync_status(state: State<'_, AppState>) -> Result<SyncStatusResponse, String> {
    state.refresh_peers_from_server().await;
    let inner = state.lock_inner()?;
    let meta = state.lock_sync_meta()?;
    Ok(SyncStatusResponse {
        running: meta.running && inner.team.is_none(),
        device_id: inner.identity.device_id().to_string(),
        device_name: state.device_name.clone(),
        endpoint_url: meta.endpoint_url.clone(),
        port: meta.local_port,
        tailscale_ip: meta.tailscale_ip.clone(),
        peers: if inner.team.is_none() {
            inner.peers.list()
        } else {
            Vec::new()
        },
        last_error: meta.last_error.clone(),
        last_synced_at: meta.last_synced_at.clone(),
    })
}

#[tauri::command]
pub async fn sync_list_peers(state: State<'_, AppState>) -> Result<Vec<PeerRecord>, String> {
    state.refresh_peers_from_server().await;
    let inner = state.lock_inner()?;
    Ok(inner.peers.list())
}

#[tauri::command]
pub async fn sync_unpair(
    state: State<'_, AppState>,
    device_id: String,
) -> Result<Vec<PeerRecord>, String> {
    let _mode = state.team_gate.lock().await;
    crate::team::require_local(&*state.lock_inner()?)?;
    state.refresh_peers_from_server().await;
    let (updated_peers, list) = {
        let mut inner = state.lock_inner()?;
        inner
            .peers
            .remove(device_id.trim())
            .map_err(|e| e.to_string())?;
        (inner.peers.clone(), inner.peers.list())
    };
    state.sync_peers_to_server(updated_peers).await;
    Ok(list)
}

#[tauri::command]
pub async fn check_for_updates(app: AppHandle) -> Result<UpdateInfo, String> {
    if option_env!("YARDSHIFT_TEAM_PILOT").is_some() {
        return Err("Pilot builds do not use the stable update feed.".into());
    }
    updater::check_for_updates(&app).await
}

#[tauri::command]
pub async fn install_update(app: AppHandle) -> Result<UpdateInstallResult, String> {
    if option_env!("YARDSHIFT_TEAM_PILOT").is_some() {
        return Err("Pilot builds do not install stable updates.".into());
    }
    updater::install_update(&app).await
}

#[cfg(test)]
mod pairing_race_tests {
    use std::time::Duration;

    use yardshift_core::FleetData;
    use yardshift_sync::server::{start_server, SyncServerConfig, SyncState};
    use yardshift_sync::{DeviceIdentity, PeerStore};

    use super::pick_reachable_endpoint;

    #[tokio::test]
    async fn picks_live_server_when_first_candidate_is_unreachable() {
        // Grab an ephemeral port and immediately close it so it refuses connections.
        let closed_port = {
            let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind closed port");
            listener.local_addr().expect("local addr").port()
        };
        let dead_url = format!("http://127.0.0.1:{closed_port}");

        let state = SyncState::new(
            DeviceIdentity::generate(),
            "Test-Host",
            PeerStore::in_memory(),
            FleetData::empty(),
        );
        let handle = start_server(SyncServerConfig::loopback_ephemeral("Test-Host"), state)
            .await
            .expect("start sync server");
        let live_url = handle.endpoint_url();

        let candidates = vec![dead_url, live_url.clone()];
        let winner = pick_reachable_endpoint(&candidates, Duration::from_secs(2)).await;
        assert_eq!(winner.as_deref(), Some(live_url.as_str()));

        handle.shutdown().await;
    }
}

#[cfg(test)]
mod solo2_carryover_tests {
    use super::{build_day_view, is_reserved_carryover_truck, previous_day_solo2_rows};
    use chrono::NaiveDate;
    use yardshift_core::{AssignmentRow, DaySchedule, FleetData};

    fn row(name: &str, truck: &str, route: &str) -> AssignmentRow {
        AssignmentRow {
            name: name.into(),
            truck: truck.into(),
            route: route.into(),
            ..Default::default()
        }
    }

    fn day(rows: Vec<AssignmentRow>) -> DaySchedule {
        DaySchedule {
            rows,
            updated_rev: 1,
            updated_at: String::new(),
        }
    }

    #[test]
    fn derives_only_yesterdays_solo_two_and_does_not_repeat_historical_rows() {
        let mut data = FleetData::empty();
        data.days.insert(
            "2026-12-29".into(),
            day(vec![
                row("Driver One", "T-01", "Solo2 12/29"),
                row("Driver Two", "T-02", "Solo 1"),
                row("Driver Three", "T-03", "Solo 2 12/28"),
            ]),
        );
        let result = previous_day_solo2_rows(&data, NaiveDate::from_ymd_opt(2026, 12, 30).unwrap());
        assert_eq!(result.len(), 1);
        assert_eq!(result[0].row.truck, "T-01");
        assert_eq!(result[0].origin_date, "2026-12-29");
        assert!(
            previous_day_solo2_rows(&data, NaiveDate::from_ymd_opt(2026, 12, 31).unwrap())
                .is_empty()
        );
    }

    #[test]
    fn legacy_dated_carryover_is_not_duplicated_and_reserved_truck_is_not_spare() {
        let mut data = FleetData::empty();
        data.fleet.insert(
            "T-01".into(),
            yardshift_core::Truck {
                id: "T-01".into(),
                make: "Test".into(),
                is_sleeper: true,
                tags: vec![],
                status: yardshift_core::TruckStatus::Active,
                flagged: false,
                note: String::new(),
                pinned_status: false,
                updated_rev: 1,
            },
        );
        data.days.insert(
            "2026-12-29".into(),
            day(vec![row("Driver One", "T-01", "Solo 2")]),
        );
        data.days.insert(
            "2026-12-30".into(),
            day(vec![row("Driver One", "T-01", "Solo 2 12/29")]),
        );
        let date = NaiveDate::from_ymd_opt(2026, 12, 30).unwrap();
        assert!(previous_day_solo2_rows(&data, date).is_empty());
        assert!(is_reserved_carryover_truck(&data, "2026-12-30", "T-01"));
        let view = build_day_view("2026-12-30", &data, false);
        assert!(view.free_spares.is_empty());
    }
}

#[tauri::command]
pub async fn test_ntfy_notification(
    server_url: String,
    topic: String,
    priority: u8,
) -> Result<String, String> {
    crate::ntfy::send_ntfy_push(
        &server_url,
        &topic,
        "YardShift test",
        "Test alert from YardShift.",
        priority,
    )
    .await?;
    Ok("Test alert sent to ntfy.".to_string())
}
