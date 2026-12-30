use crate::model::{
    normalize_key, AssignmentRow, DaySchedule, DispatchSettings, FleetData, Truck, TruckStatus,
    SCHEMA_VERSION,
};
use crate::solver::free_spares;
use crate::CoreError;
use regex::Regex;
use serde::Deserialize;
use std::collections::{BTreeMap, HashMap, HashSet};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PasteMode {
    Table,
    Names,
    Trucks,
    Refresh,
}

/// Parses TSV lines preserving empty lines and trailing blank rows, handling quoted fields.
fn parse_tsv_lines(text: &str) -> Vec<Vec<String>> {
    if text.is_empty() {
        return Vec::new();
    }

    let mut rows = Vec::new();
    let mut row = Vec::new();
    let mut field = String::new();
    let mut in_quotes = false;
    let mut chars = text.chars().peekable();

    while let Some(c) = chars.next() {
        if in_quotes {
            if c == '"' {
                if chars.peek() == Some(&'"') {
                    chars.next();
                    field.push('"');
                } else {
                    in_quotes = false;
                }
            } else {
                field.push(c);
            }
        } else {
            match c {
                '"' if field.is_empty() => in_quotes = true,
                '\t' => {
                    row.push(field.trim().to_string());
                    field.clear();
                }
                '\n' => {
                    row.push(field.trim().to_string());
                    field.clear();
                    rows.push(std::mem::take(&mut row));
                }
                '\r' => {
                    if chars.peek() == Some(&'\n') {
                        chars.next();
                    }
                    row.push(field.trim().to_string());
                    field.clear();
                    rows.push(std::mem::take(&mut row));
                }
                _ => field.push(c),
            }
        }
    }

    // Push final line if there was content or a non-empty field (a trailing newline alone
    // ends the previous line, whereas an explicit trailing blank line with `\n\n` already pushed an empty row).
    if !field.is_empty() || !row.is_empty() {
        row.push(field.trim().to_string());
        rows.push(row);
    }

    rows
}

fn valid_truck_id(s: &str) -> bool {
    Regex::new(r"^[A-Z0-9-]+$")
        .map(|re| re.is_match(s))
        .unwrap_or(false)
}

/// Parses pasted spreadsheet cells according to `mode`, preserving row order and trailing blank rows.
pub fn parse_sheet(
    text: &str,
    mode: PasteMode,
    existing_rows: &[AssignmentRow],
    settings: &DispatchSettings,
) -> Result<Vec<AssignmentRow>, CoreError> {
    let mut lines = parse_tsv_lines(text);
    if lines.is_empty() {
        return Err(CoreError::Validation("Paste cells first.".to_string()));
    }

    let mut header: HashMap<String, usize> = HashMap::new();
    let scan_limit = lines.len().min(5);
    let mut header_idx: Option<usize> = None;
    for (j, line) in lines.iter().take(scan_limit).enumerate() {
        let h: Vec<String> = line.iter().map(|x| normalize_key(x)).collect();
        if h.iter().any(|x| x == "driver name") || (mode == PasteMode::Trucks && h == ["truck"]) {
            for (k, col_name) in h.into_iter().enumerate() {
                if !col_name.is_empty() {
                    header.insert(col_name, k);
                }
            }
            header_idx = Some(j);
            break;
        }
    }
    if let Some(j) = header_idx {
        lines.drain(0..=j);
    }

    if mode == PasteMode::Trucks && !existing_rows.is_empty() && lines.len() != existing_rows.len()
    {
        return Err(CoreError::Validation(format!(
            "{} cells for {} rows. Include all blank cells or use a new date.",
            lines.len(),
            existing_rows.len()
        )));
    }

    let mut out = Vec::with_capacity(lines.len());
    for (j, line) in lines.iter().enumerate() {
        let at = |k: usize| line.get(k).map(String::as_str).unwrap_or("");

        let mut row = match mode {
            PasteMode::Names => {
                if line.len() > 1 {
                    return Err(CoreError::Validation("Select one column only.".to_string()));
                }
                AssignmentRow::new(at(0), "", "", "", settings)
            }
            PasteMode::Trucks => {
                if line.len() > 1 {
                    return Err(CoreError::Validation("Select one column only.".to_string()));
                }
                let mut r = existing_rows
                    .get(j)
                    .cloned()
                    .unwrap_or_else(AssignmentRow::blank);
                r.truck = at(0).trim().to_uppercase();
                r
            }
            PasteMode::Table | PasteMode::Refresh => {
                let first_is_num = !at(0).is_empty() && at(0).chars().all(|c| c.is_ascii_digit());
                let offset = usize::from(first_is_num || line.len() == 6);

                let mut r = if !header.is_empty() {
                    if !header.contains_key("truck") {
                        return Err(CoreError::Validation(
                            "Include the Truck column, even when empty.".to_string(),
                        ));
                    }
                    let get_col = |k: &str| header.get(k).copied().map(at).unwrap_or("");
                    AssignmentRow::new(
                        get_col("driver name"),
                        get_col("truck"),
                        get_col("requested time"),
                        get_col("route"),
                        settings,
                    )
                } else if line.iter().all(|c| c.is_empty()) {
                    AssignmentRow::blank()
                } else {
                    let effective = line.len().saturating_sub(offset);
                    if (3..=5).contains(&effective) {
                        AssignmentRow::new(
                            at(offset),
                            at(offset + 1),
                            at(offset + 2),
                            at(offset + 4),
                            settings,
                        )
                    } else {
                        return Err(CoreError::Validation(format!(
                            "Check row {}. Copy Driver Name through Route, including empty cells.",
                            j + 1
                        )));
                    }
                };

                r.cycle = if !header.is_empty() {
                    header
                        .get("cycle check")
                        .copied()
                        .map(at)
                        .unwrap_or("")
                        .to_string()
                } else {
                    at(offset + 3).to_string()
                };

                if mode == PasteMode::Refresh && !r.name.trim().is_empty() {
                    let key = normalize_key(&r.name);
                    if let Some(prev) = existing_rows
                        .iter()
                        .find(|old| normalize_key(&old.name) == key)
                    {
                        r.locked = prev.locked;
                        r.exception_stamp = prev.exception_stamp.clone();
                    }
                }

                r
            }
        };

        row.truck = row.truck.trim().to_uppercase();
        if !row.truck.is_empty() && !valid_truck_id(&row.truck) {
            return Err(CoreError::Validation(format!(
                "Invalid truck cell on row {}",
                j + 1
            )));
        }

        out.push(row);
    }

    if mode != PasteMode::Trucks && !out.iter().any(AssignmentRow::is_active) {
        return Err(CoreError::Validation(
            "No assignment rows found.".to_string(),
        ));
    }

    Ok(out)
}

/// Returns the exact truck column in original row order, preserving blank lines.
pub fn format_copy_trucks(rows: &[AssignmentRow]) -> String {
    rows.iter()
        .map(|r| r.truck.as_str())
        .collect::<Vec<_>>()
        .join("\n")
}

/// Formats a readable summary of active spare trucks not assigned in `rows`.
pub fn format_spare_list(
    fleet: &BTreeMap<String, Truck>,
    rows: &[AssignmentRow],
    settings: &DispatchSettings,
) -> String {
    let spares = free_spares(rows, fleet);
    if spares.is_empty() {
        return "No spare trucks available.".to_string();
    }

    spares
        .into_iter()
        .map(|id| {
            let t = &fleet[&id];
            let kind = if t.is_sleeper { "Sleeper" } else { "Day cab" };
            let mut parts = vec![id, kind.to_string()];
            if !t.make.trim().is_empty() {
                parts.push(t.make.trim().to_string());
            }
            if t.flagged {
                parts.push(format!("[{}]", settings.issue_flag_label));
            }
            if !t.tags.is_empty() {
                parts.push(format!("({})", t.tags.join(", ")));
            }
            parts.join("  ")
        })
        .collect::<Vec<_>>()
        .join("\n")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
enum ReportSection {
    OnHold,
    Flagged,
    Down,
}

/// Parses a 3-section truck status & issue report into an updated fleet map and change notices.
///
/// Recognized headings (case-insensitive):
/// - On hold: `"out of assignment"` or `"on hold"`
/// - Flagged: `"geotab issues"`, `"telematics"`, `"telematics / eld"`, or `settings.issue_flag_label`
/// - Down: `"down trucks"`
///
/// The pasted report is authoritative: for each section present in the report, trucks not
/// listed under it are cleared back to `Active` / unflagged. Sections absent from the report
/// leave their state untouched. Blank/placeholder rows are skipped and unknown trucks are
/// reported as notices instead of aborting the import.
pub fn parse_issue_report(
    text: &str,
    fleet: &BTreeMap<String, Truck>,
    settings: &DispatchSettings,
) -> Result<(BTreeMap<String, Truck>, Vec<String>), CoreError> {
    let (updated, changes, _) =
        parse_issue_report_with_options(text, fleet, settings, &HashSet::new())?;
    Ok((updated, changes))
}

/// Summary counts for a parsed issue report.
#[derive(Debug, Clone, PartialEq, Eq, Default, serde::Serialize, serde::Deserialize)]
pub struct IssueReportCounts {
    pub on_hold_count: usize,
    pub down_count: usize,
    pub flagged_count: usize,
    pub unknown_count: usize,
    pub pinned_kept_count: usize,
}

/// Result of [`parse_issue_report_with_options`]: updated fleet, change notices, reactivations.
pub type IssueReportOutcome = (
    BTreeMap<String, Truck>,
    Vec<String>,
    Vec<PendingReactivation>,
);

/// Result of [`parse_issue_report_detailed`]: updated fleet, change notices, reactivations, counts.
pub type IssueReportDetailedOutcome = (
    BTreeMap<String, Truck>,
    Vec<String>,
    Vec<PendingReactivation>,
    IssueReportCounts,
);

/// A truck that was Down/OnHold but is absent from the pasted report (candidate for reactivation).
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct PendingReactivation {
    pub id: String,
    pub previous_status: TruckStatus,
    pub previous_note: String,
    pub make: String,
    pub is_sleeper: bool,
}

/// Like [`parse_issue_report`], but reports pending reactivations and lets callers keep
/// selected trucks at their previous Down/OnHold state via `keep_blocked`.
pub fn parse_issue_report_with_options(
    text: &str,
    fleet: &BTreeMap<String, Truck>,
    settings: &DispatchSettings,
    keep_blocked: &HashSet<String>,
) -> Result<IssueReportOutcome, CoreError> {
    let (updated, changes, reactivations, _) =
        parse_issue_report_detailed(text, fleet, settings, keep_blocked)?;
    Ok((updated, changes, reactivations))
}

/// Like [`parse_issue_report_with_options`], but also returns structured counts and honors
/// `truck.pinned_status` by keeping pinned Down/OnHold trucks blocked without reactivation prompts.
pub fn parse_issue_report_detailed(
    text: &str,
    fleet: &BTreeMap<String, Truck>,
    settings: &DispatchSettings,
    keep_blocked: &HashSet<String>,
) -> Result<IssueReportDetailedOutcome, CoreError> {
    let mut found: HashMap<String, HashSet<ReportSection>> = HashMap::new();
    let mut notes: HashMap<(String, ReportSection), String> = HashMap::new();
    let mut seen: HashSet<ReportSection> = HashSet::new();
    let mut unknown_notices: Vec<String> = Vec::new();
    let mut current_section: Option<ReportSection> = None;

    let custom_flag_heading = normalize_key(&settings.issue_flag_label);

    for line in parse_tsv_lines(text) {
        let mut cells: Vec<String> = line.into_iter().filter(|s| !s.is_empty()).collect();
        if cells.is_empty() {
            continue;
        }

        let heading = normalize_key(&cells[0]);
        let matched_section = match heading.as_str() {
            "down trucks" => Some(ReportSection::Down),
            "out of assignment" | "on hold" => Some(ReportSection::OnHold),
            "geotab issues" | "telematics" | "telematics / eld" => Some(ReportSection::Flagged),
            h if !custom_flag_heading.is_empty() && h == custom_flag_heading => {
                Some(ReportSection::Flagged)
            }
            _ => None,
        };

        if let Some(sec) = matched_section {
            current_section = Some(sec);
            seen.insert(sec);
            continue;
        }

        let Some(sec) = current_section else {
            return Err(CoreError::Validation(
                "Paste the section headings along with the issue rows.".to_string(),
            ));
        };

        if cells.len() == 1 && cells[0].contains(char::is_whitespace) {
            let joined = cells.remove(0);
            cells = joined.split_whitespace().map(str::to_string).collect();
        }

        if is_row_index_cell(&cells[0]) {
            if cells.len() == 1 {
                continue;
            }
            cells.remove(0);
        }

        if cells.is_empty() || is_blank_or_placeholder_cell(&cells[0]) {
            continue;
        }

        let truck_id = cells[0].trim().to_uppercase();
        if !fleet.contains_key(&truck_id) {
            unknown_notices.push(format!(
                "{truck_id}   Not in Fleet • skipped (add in Fleet first)"
            ));
            continue;
        }

        found.entry(truck_id.clone()).or_default().insert(sec);
        let note = cells[1..].join(" ");
        notes.insert((truck_id, sec), note);
    }

    if seen.is_empty() {
        return Err(CoreError::Validation(format!(
            "Include Out of assignment, {} and Down Trucks headings.",
            settings.issue_flag_label
        )));
    }
    if found.is_empty() && !unknown_notices.is_empty() {
        return Err(CoreError::Validation(format!(
            "No matching trucks found in Fleet ({} unknown). Add trucks in Fleet first.",
            unknown_notices.len()
        )));
    }

    let mut counts = IssueReportCounts {
        on_hold_count: found
            .values()
            .filter(|s| s.contains(&ReportSection::OnHold))
            .count(),
        down_count: found
            .values()
            .filter(|s| s.contains(&ReportSection::Down))
            .count(),
        flagged_count: found
            .values()
            .filter(|s| s.contains(&ReportSection::Flagged))
            .count(),
        unknown_count: unknown_notices.len(),
        pinned_kept_count: 0,
    };

    let mut updated = fleet.clone();
    let mut changes = Vec::new();
    let mut reactivations = Vec::new();

    for (id, truck) in updated.iter_mut() {
        let flags = found.get(id);
        let has_down = flags.is_some_and(|s| s.contains(&ReportSection::Down));
        let has_hold = flags.is_some_and(|s| s.contains(&ReportSection::OnHold));
        let has_flagged = flags.is_some_and(|s| s.contains(&ReportSection::Flagged));

        let prev_status = truck.status;
        if has_down {
            truck.status = TruckStatus::Down;
            truck.note = notes
                .get(&(id.clone(), ReportSection::Down))
                .cloned()
                .unwrap_or_default();
        } else if has_hold {
            truck.status = TruckStatus::OnHold;
            truck.note = notes
                .get(&(id.clone(), ReportSection::OnHold))
                .cloned()
                .unwrap_or_default();
        } else if (prev_status == TruckStatus::Down && seen.contains(&ReportSection::Down))
            || (prev_status == TruckStatus::OnHold && seen.contains(&ReportSection::OnHold))
        {
            if truck.pinned_status {
                counts.pinned_kept_count += 1;
                changes.push(format!(
                    "{id}   Pinned {} (kept automatically)",
                    truck.status
                ));
            } else {
                reactivations.push(PendingReactivation {
                    id: id.clone(),
                    previous_status: prev_status,
                    previous_note: truck.note.clone(),
                    make: truck.make.clone(),
                    is_sleeper: truck.is_sleeper,
                });
                if keep_blocked.contains(id) {
                    changes.push(format!("{id}   Kept {} (per confirmation)", truck.status));
                } else {
                    truck.status = TruckStatus::Active;
                    truck.note = if has_flagged {
                        notes
                            .get(&(id.clone(), ReportSection::Flagged))
                            .cloned()
                            .unwrap_or_default()
                    } else {
                        String::new()
                    };
                    changes.push(format!("{id}   Back to Active"));
                }
            }
        } else if has_flagged {
            if let Some(flag_note) = notes
                .get(&(id.clone(), ReportSection::Flagged))
                .filter(|n| !n.is_empty())
            {
                truck.note = flag_note.clone();
            }
        }

        let prev_flagged = truck.flagged;
        if seen.contains(&ReportSection::Flagged) {
            truck.flagged = has_flagged;
            if prev_flagged && !has_flagged {
                changes.push(format!("{id}   {} cleared", settings.issue_flag_label));
            }
        } else if has_flagged {
            truck.flagged = true;
        }

        if flags.is_some() {
            let flag_suffix = if truck.flagged {
                format!(" + {}", settings.issue_flag_label)
            } else {
                String::new()
            };
            changes.push(format!(
                "{id}   {}{flag_suffix}   {}",
                truck.status, truck.note
            ));
        }
    }

    changes.extend(unknown_notices);
    Ok((updated, changes, reactivations, counts))
}

fn is_blank_or_placeholder_cell(s: &str) -> bool {
    let t = s.trim();
    if t.is_empty() || !t.chars().any(|c| c.is_ascii_alphanumeric()) {
        return true;
    }
    matches!(t.to_lowercase().as_str(), "none" | "n/a" | "na")
}

fn is_row_index_cell(s: &str) -> bool {
    !s.is_empty() && s.len() < 4 && s.chars().all(|c| c.is_ascii_digit())
}

#[derive(Deserialize)]
struct LegacyTruck {
    #[serde(default)]
    make: String,
    #[serde(default)]
    sleep: bool,
    #[serde(default)]
    status: String,
    #[serde(default)]
    geo: bool,
    #[serde(default)]
    note: String,
}

#[derive(Deserialize)]
struct LegacyRow {
    #[serde(default)]
    name: String,
    #[serde(default)]
    truck: String,
    #[serde(default)]
    time: String,
    #[serde(default)]
    route: String,
    #[serde(default)]
    cycle: String,
    #[serde(default)]
    solo: bool,
    #[serde(default)]
    lock: bool,
    #[serde(default)]
    exception: String,
}

#[derive(Deserialize)]
struct LegacyFleetFile {
    #[serde(default)]
    fleet: BTreeMap<String, LegacyTruck>,
    #[serde(default)]
    days: BTreeMap<String, Vec<LegacyRow>>,
    #[serde(default)]
    updated: String,
}

/// Imports a legacy v0.5 `fleet.json` document into the company-agnostic `FleetData` schema.
pub fn import_legacy_v05_json(json_str: &str) -> Result<FleetData, CoreError> {
    let legacy: LegacyFleetFile = serde_json::from_str(json_str)?;

    let mut data = FleetData::empty();
    data.schema_version = SCHEMA_VERSION;
    data.updated_at = legacy.updated;

    for (raw_id, t) in legacy.fleet {
        let id = raw_id.trim().to_uppercase();
        if id.is_empty() {
            continue;
        }
        let status = match normalize_key(&t.status).as_str() {
            "down" => TruckStatus::Down,
            "on hold" | "onhold" => TruckStatus::OnHold,
            "" | "active" => TruckStatus::Active,
            other => {
                return Err(CoreError::Validation(format!(
                    "Invalid legacy truck status '{other}' for {id}"
                )));
            }
        };
        data.fleet.insert(
            id.clone(),
            Truck {
                id,
                make: t.make.trim().to_string(),
                is_sleeper: t.sleep,
                tags: Vec::new(),
                status,
                flagged: t.geo,
                pinned_status: false,
                note: t.note,
                updated_rev: 0,
            },
        );
    }

    for (day, rows) in legacy.days {
        let converted_rows = rows
            .into_iter()
            .map(|r| AssignmentRow {
                name: r.name,
                truck: r.truck.trim().to_uppercase(),
                time: r.time,
                cycle: r.cycle,
                route: r.route,
                priority_tour: r.solo,
                locked: r.lock,
                exception_stamp: r.exception,
                alert_muted: false,
            })
            .collect();

        data.days.insert(
            day,
            DaySchedule {
                rows: converted_rows,
                updated_rev: 0,
                updated_at: String::new(),
            },
        );
    }

    Ok(data)
}
