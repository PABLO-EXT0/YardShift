pub mod io_formats;
pub mod model;
pub mod solver;
pub mod storage;

use thiserror::Error;

#[derive(Debug, Error)]
pub enum CoreError {
    #[error("{0}")]
    Validation(String),

    #[error("JSON error: {0}")]
    Json(#[from] serde_json::Error),

    #[error("IO error: {0}")]
    Io(#[from] std::io::Error),
}

pub use io_formats::{
    format_copy_trucks, format_spare_list, import_legacy_v05_json, parse_issue_report,
    parse_issue_report_detailed, parse_issue_report_with_options, parse_sheet, IssueReportCounts,
    PasteMode, PendingReactivation,
};
pub use model::{
    carryover_date_label, normalize_key, AssignmentRow, DaySchedule, DispatchSettings, DriverRule,
    FleetData, Truck, TruckStatus, SCHEMA_VERSION,
};
pub use solver::{
    can_reuse_pair, check_truck_eligibility, free_spares, plan_assignments,
    plan_assignments_with_context, spare_choices, validate_issues, validate_issues_for_date,
    IssueSeverity, RowIssue,
};
pub use storage::{
    list_backups, load_fleet_data, remember_driver_names, restore_backup, save_with_backup,
    trim_days, write_atomic, MAX_BACKUPS,
};

pub mod board;
