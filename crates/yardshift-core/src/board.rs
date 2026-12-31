use crate::{
    carryover_date_label, free_spares, validate_issues_for_date, AssignmentRow, DaySchedule,
    DispatchSettings, FleetData, IssueSeverity, PasteMode, RowIssue,
};
use chrono::NaiveDate;
use serde::Serialize;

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

pub fn validate_date(date: &str) -> Result<NaiveDate, String> {
    NaiveDate::parse_from_str(date.trim(), "%Y-%m-%d")
        .map_err(|_| format!("Invalid date '{date}'. Expected YYYY-MM-DD."))
}

pub fn recent_days_rows(
    data: &FleetData,
    date: NaiveDate,
    lookback: i64,
) -> Vec<Vec<AssignmentRow>> {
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

pub fn previous_day_solo2_rows(data: &FleetData, date: NaiveDate) -> Vec<CarryoverRow> {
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

pub fn legacy_matches(candidate: &AssignmentRow, entry: &CarryoverRow, date: NaiveDate) -> bool {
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

pub fn previous_day_solo2_starts(data: &FleetData, date: NaiveDate) -> Vec<CarryoverRow> {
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

pub fn is_reserved_carryover_truck(data: &FleetData, date: &str, truck: &str) -> bool {
    let Ok(day) = validate_date(date) else {
        return false;
    };
    let key = truck.trim();
    !key.is_empty()
        && previous_day_solo2_starts(data, day)
            .iter()
            .any(|entry| entry.row.truck.trim().eq_ignore_ascii_case(key))
}

pub fn build_day_view(date: &str, data: &FleetData, can_undo: bool) -> DayViewResponse {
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

pub fn touch_day(day: &mut DaySchedule, new_rev: u64) {
    day.updated_rev = new_rev;
    day.updated_at = chrono::Utc::now().to_rfc3339();
}

pub fn normalize_row(mut row: AssignmentRow, settings: &DispatchSettings) -> AssignmentRow {
    row.truck = row.truck.trim().to_uppercase();
    row.priority_tour = row.priority_tour || settings.is_priority_tour(&row.route);
    row
}

pub fn parse_mode(mode: &str) -> Result<PasteMode, String> {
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
