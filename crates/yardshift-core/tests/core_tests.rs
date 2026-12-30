use chrono::NaiveDate;
use std::collections::BTreeMap;
use tempfile::tempdir;
use yardshift_core::{
    carryover_date_label, format_copy_trucks, format_spare_list, free_spares,
    import_legacy_v05_json, list_backups, load_fleet_data, parse_issue_report,
    parse_issue_report_detailed, parse_issue_report_with_options, parse_sheet, plan_assignments,
    plan_assignments_with_context, restore_backup, save_with_backup, spare_choices, trim_days,
    validate_issues, validate_issues_for_date, write_atomic, AssignmentRow, DaySchedule,
    DispatchSettings, DriverRule, FleetData, IssueSeverity, PasteMode, Truck, TruckStatus,
    MAX_BACKUPS, SCHEMA_VERSION,
};

fn make_truck(id: &str, make: &str, is_sleeper: bool) -> Truck {
    Truck::new(id, make, is_sleeper)
}

#[test]
fn empty_state_has_no_trucks_or_days_and_generic_defaults() {
    let data = FleetData::empty();
    assert_eq!(data.schema_version, SCHEMA_VERSION);
    assert!(data.fleet.is_empty());
    assert!(data.days.is_empty());
    assert_eq!(data.settings.primary_tour_label, "Standard");
    assert_eq!(data.settings.priority_tour_label, "Long-haul / Sleeper");
    assert_eq!(data.settings.sleeper_reserve_count, 2);
    assert_eq!(data.settings.issue_flag_label, "Telematics / ELD");
    assert_eq!(
        data.settings.reuse_hour_pairs,
        vec![(4, 19), (4, 21), (4, 23)]
    );
    assert_eq!(data.settings.retention_days, 14);
    assert!(data.settings.preferred_priority_tag_or_prefix.is_empty());
    assert!(data.settings.driver_rules.is_empty());
    assert!(data.driver_names.is_empty());
}

#[test]
fn driver_directory_survives_history_retention_and_deduplicates_names() {
    let mut data = FleetData::empty();
    data.days.insert(
        "2026-01-01".into(),
        DaySchedule {
            rows: vec![
                AssignmentRow {
                    name: "Fixture Alex".into(),
                    ..Default::default()
                },
                AssignmentRow {
                    name: "fixture  alex".into(),
                    ..Default::default()
                },
                AssignmentRow {
                    name: "Fixture Alexis".into(),
                    ..Default::default()
                },
            ],
            ..Default::default()
        },
    );
    let today = NaiveDate::from_ymd_opt(2026, 12, 26).unwrap();
    assert!(trim_days(&mut data, today));
    assert!(data.days.is_empty());
    assert_eq!(data.driver_names, vec!["Fixture Alex", "Fixture Alexis"]);
    let saved = serde_json::to_string(&data).unwrap();
    let mut restored: FleetData = serde_json::from_str(&saved).unwrap();
    assert!(!trim_days(&mut restored, today));
    assert_eq!(restored.driver_names, data.driver_names);
}

#[test]
fn solver_prioritizes_clean_preferred_then_flagged_preferred_then_continuity_then_other_sleepers() {
    let mut settings = DispatchSettings {
        preferred_priority_tag_or_prefix: "PRI-".to_string(),
        sleeper_reserve_count: 0,
        ..Default::default()
    };

    let mut fleet = BTreeMap::new();
    let mut pri_clean = make_truck("PRI-301", "MakeA", true);
    pri_clean.tags = vec!["priority".to_string()];
    fleet.insert(pri_clean.id.clone(), pri_clean);

    let mut pri_flagged = make_truck("PRI-302", "MakeA", true);
    pri_flagged.flagged = true;
    fleet.insert(pri_flagged.id.clone(), pri_flagged);

    let slp_continuity = make_truck("SLP-201", "MakeB", true);
    fleet.insert(slp_continuity.id.clone(), slp_continuity);

    let slp_other = make_truck("SLP-202", "MakeB", true);
    fleet.insert(slp_other.id.clone(), slp_other);

    let yesterday = vec![AssignmentRow::new(
        "Driver Alpha",
        "SLP-201",
        "05:00",
        "Solo 2",
        &settings,
    )];
    let single = vec![AssignmentRow::new(
        "Driver Alpha",
        "",
        "05:00",
        "Solo 2",
        &settings,
    )];

    // 1. Clean preferred beats continuity.
    let p1 = plan_assignments(&single, &fleet, &yesterday, &settings, false);
    assert_eq!(p1[0].truck, "PRI-301", "clean preferred beats continuity");

    // 2. Without clean preferred, flagged preferred beats continuity and other sleepers.
    fleet.remove("PRI-301");
    let p2 = plan_assignments(&single, &fleet, &yesterday, &settings, false);
    assert_eq!(p2[0].truck, "PRI-302", "flagged preferred beats continuity");

    // 3. Without any preferred, continuity beats other clean sleeper.
    fleet.remove("PRI-302");
    let p3 = plan_assignments(&single, &fleet, &yesterday, &settings, false);
    assert_eq!(
        p3[0].truck, "SLP-201",
        "continuity beats other clean sleeper"
    );

    // 4. Multi-driver global MCF optimizes total cost: keeps Alpha on continuity while still
    // assigning preferred units to Beta & Gamma.
    let mut pri_clean2 = make_truck("PRI-301", "MakeA", true);
    pri_clean2.tags = vec!["priority".to_string()];
    fleet.insert(pri_clean2.id.clone(), pri_clean2);
    let mut pri_flagged2 = make_truck("PRI-302", "MakeA", true);
    pri_flagged2.flagged = true;
    fleet.insert(pri_flagged2.id.clone(), pri_flagged2);

    let rows = vec![
        AssignmentRow::new("Driver Alpha", "", "05:00", "Solo 2", &settings),
        AssignmentRow::new("Driver Beta", "", "05:30", "Long-haul", &settings),
        AssignmentRow::new("Driver Gamma", "", "06:00", "Sleeper", &settings),
    ];
    let planned = plan_assignments(&rows, &fleet, &yesterday, &settings, false);
    assert_eq!(planned[0].truck, "SLP-201", "MCF keeps Alpha on continuity");
    let others: Vec<&str> = vec![planned[1].truck.as_str(), planned[2].truck.as_str()];
    assert!(others.contains(&"PRI-301"));
    assert!(others.contains(&"PRI-302"));

    // Also test tag-based preference (without prefix match).
    settings.preferred_priority_tag_or_prefix = "express".to_string();
    let mut tagged_clean = make_truck("SLP-209", "MakeC", true);
    tagged_clean.tags = vec!["Express".to_string()];
    fleet.insert(tagged_clean.id.clone(), tagged_clean);

    let planned_tag = plan_assignments(&single, &fleet, &yesterday, &settings, false);
    assert_eq!(planned_tag[0].truck, "SLP-209");
}

#[test]
fn solver_respects_sleeper_reserve_count_on_standard_rows() {
    let settings = DispatchSettings {
        sleeper_reserve_count: 2,
        ..Default::default()
    };

    let mut fleet = BTreeMap::new();
    fleet.insert("TRK-101".into(), make_truck("TRK-101", "MakeA", false));
    fleet.insert("SLP-201".into(), make_truck("SLP-201", "MakeA", true));
    fleet.insert("SLP-202".into(), make_truck("SLP-202", "MakeA", true));
    fleet.insert("SLP-203".into(), make_truck("SLP-203", "MakeA", true));

    let rows = vec![
        AssignmentRow::new("Driver Alpha", "", "06:00", "Local", &settings),
        AssignmentRow::new("Driver Beta", "", "06:30", "Local", &settings),
        AssignmentRow::new("Driver Gamma", "", "07:00", "Local", &settings),
    ];

    let planned = plan_assignments(&rows, &fleet, &[], &settings, false);
    let assigned: Vec<&str> = planned
        .iter()
        .filter(|r| !r.truck.is_empty())
        .map(|r| r.truck.as_str())
        .collect();
    assert_eq!(
        assigned.len(),
        2,
        "only 1 day cab + 1 sleeper (2 sleepers reserved)"
    );
    assert!(assigned.contains(&"TRK-101"));

    let spares = free_spares(&planned, &fleet);
    let spare_sleepers = spares.iter().filter(|id| fleet[*id].is_sleeper).count();
    assert_eq!(spare_sleepers, 2);
}

#[test]
fn solver_enforces_driver_rules_and_priority_rank() {
    let settings = DispatchSettings {
        sleeper_reserve_count: 0,
        driver_rules: vec![
            DriverRule {
                driver_name: "Driver Alpha".into(),
                allowed_makes: vec!["MakeV".into()],
                preferred_unit: Some("TRK-101".into()),
                exclude_prefixes: vec!["EXCL-".into()],
                exclude_sleeper_on_primary: true,
                priority_rank: 10,
            },
            DriverRule {
                driver_name: "Driver Beta".into(),
                allowed_makes: vec!["MakeV".into()],
                preferred_unit: Some("TRK-101".into()),
                exclude_prefixes: vec!["EXCL-".into()],
                exclude_sleeper_on_primary: true,
                priority_rank: 5,
            },
        ],
        ..Default::default()
    };

    let mut fleet = BTreeMap::new();
    fleet.insert("TRK-101".into(), make_truck("TRK-101", "MakeV", false));
    fleet.insert("TRK-102".into(), make_truck("TRK-102", "MakeV", false));
    fleet.insert("EXCL-103".into(), make_truck("EXCL-103", "MakeV", false));
    fleet.insert("TRK-104".into(), make_truck("TRK-104", "MakeX", false));
    fleet.insert("SLP-201".into(), make_truck("SLP-201", "MakeV", true));

    let rows = vec![
        AssignmentRow::new("Driver Beta", "", "06:00", "Standard", &settings),
        AssignmentRow::new("Driver Alpha", "", "06:00", "Standard", &settings),
    ];

    let planned = plan_assignments(&rows, &fleet, &[], &settings, false);
    assert_eq!(
        planned[1].truck, "TRK-101",
        "higher priority_rank wins preferred unit"
    );
    assert_eq!(
        planned[0].truck, "TRK-102",
        "excluded prefix, wrong make, and sleeper skipped"
    );

    // Verify conflict warning if lower-ranked driver manually takes preferred unit while higher is present.
    let mut manual = rows.clone();
    manual[0].truck = "TRK-101".into();
    manual[1].truck = "TRK-102".into();
    let issues = validate_issues(&manual, &fleet, &settings);
    assert!(issues[0]
        .iter()
        .any(|i| i.severity == IssueSeverity::Warning && i.code == "preferred_unit_conflict"));
}

#[test]
fn fill_gaps_preserves_existing_assignments_and_locked_rows() {
    let settings = DispatchSettings::default();
    let mut fleet = BTreeMap::new();
    fleet.insert("TRK-101".into(), make_truck("TRK-101", "MakeA", false));
    fleet.insert("TRK-102".into(), make_truck("TRK-102", "MakeA", false));
    fleet.insert("TRK-103".into(), make_truck("TRK-103", "MakeA", false));

    let mut rows = vec![
        AssignmentRow::new("Driver Alpha", "TRK-103", "05:00", "Standard", &settings),
        AssignmentRow::new("Driver Beta", "", "06:00", "Standard", &settings),
    ];
    let yesterday = vec![AssignmentRow::new(
        "Driver Alpha",
        "TRK-101",
        "05:00",
        "Standard",
        &settings,
    )];

    let filled = plan_assignments(&rows, &fleet, &yesterday, &settings, true);
    assert_eq!(
        filled[0].truck, "TRK-103",
        "fill_gaps preserves non-empty truck"
    );
    assert!(!filled[1].truck.is_empty());
    assert_ne!(filled[1].truck, "TRK-103");

    rows[0].locked = true;
    let replanned = plan_assignments(&rows, &fleet, &yesterday, &settings, false);
    assert_eq!(
        replanned[0].truck, "TRK-103",
        "locked row stays put even when fill_gaps=false"
    );
}

#[test]
fn reuse_hour_pairs_validate_properly() {
    let settings = DispatchSettings::default();
    let mut fleet = BTreeMap::new();
    fleet.insert("TRK-101".into(), make_truck("TRK-101", "MakeA", false));

    let ok_rows = vec![
        AssignmentRow::new("Driver Alpha", "TRK-101", "4:30 AM", "Standard", &settings),
        AssignmentRow::new("Driver Beta", "TRK-101", "19:15", "Standard", &settings),
    ];
    let ok_issues = validate_issues(&ok_rows, &fleet, &settings);
    assert!(ok_issues[0]
        .iter()
        .any(|i| i.severity == IssueSeverity::Warning && i.code == "duplicate_reuse_ok"));

    let bad_rows = vec![
        AssignmentRow::new("Driver Alpha", "TRK-101", "06:00", "Standard", &settings),
        AssignmentRow::new("Driver Beta", "TRK-101", "14:00", "Standard", &settings),
    ];
    let bad_issues = validate_issues(&bad_rows, &fleet, &settings);
    assert!(bad_issues[0]
        .iter()
        .any(|i| i.severity == IssueSeverity::Error && i.code == "duplicate_outside_window"));
}

#[test]
fn spare_choices_ranks_eligible_replacements() {
    let settings = DispatchSettings {
        preferred_priority_tag_or_prefix: "PRI-".into(),
        ..Default::default()
    };

    let mut fleet = BTreeMap::new();
    fleet.insert("TRK-101".into(), make_truck("TRK-101", "MakeA", false));
    fleet.insert("SLP-201".into(), make_truck("SLP-201", "MakeA", true));
    let mut pri_flag = make_truck("PRI-301", "MakeA", true);
    pri_flag.flagged = true;
    fleet.insert(pri_flag.id.clone(), pri_flag);
    fleet.insert("PRI-302".into(), make_truck("PRI-302", "MakeA", true));
    let mut down = make_truck("SLP-299", "MakeA", true);
    down.status = TruckStatus::Down;
    fleet.insert(down.id.clone(), down);

    let rows = vec![
        AssignmentRow::new("Driver Alpha", "", "05:00", "Solo 2", &settings),
        AssignmentRow::new("Driver Beta", "", "06:00", "Standard", &settings),
    ];

    let pri_choices = spare_choices(0, &rows, &fleet, &settings);
    assert_eq!(pri_choices, vec!["PRI-302", "PRI-301", "SLP-201"]);

    let std_choices = spare_choices(1, &rows, &fleet, &settings);
    assert_eq!(std_choices[0], "TRK-101");
    assert!(!std_choices.contains(&"SLP-299".to_string()));
}

#[test]
fn parse_sheet_modes_and_copy_preserve_order_and_trailing_blanks() {
    let settings = DispatchSettings::default();
    let table_text = "Driver Name\tTruck\tRequested Time\tCycle Check\tRoute\n\
Driver Alpha\tTRK-101\t04:00\tOK\tSolo 2\n\
\t\t\t\t\n\
Driver Beta\t\t06:00\tOK\tLocal\n\
\t\t\t\t";

    let parsed = parse_sheet(table_text, PasteMode::Table, &[], &settings).unwrap();
    assert_eq!(parsed.len(), 4);
    assert_eq!(parsed[0].name, "Driver Alpha");
    assert_eq!(parsed[0].truck, "TRK-101");
    assert!(parsed[0].priority_tour);
    assert!(!parsed[1].is_active());
    assert_eq!(parsed[2].name, "Driver Beta");
    assert!(!parsed[3].is_active());

    let copied = format_copy_trucks(&parsed);
    assert_eq!(copied, "TRK-101\n\n\n");

    let trucks_text = "TRK-101\n\nTRK-102\n\n";
    let updated = parse_sheet(trucks_text, PasteMode::Trucks, &parsed, &settings).unwrap();
    assert_eq!(updated.len(), 4);
    assert_eq!(updated[0].truck, "TRK-101");
    assert_eq!(updated[2].truck, "TRK-102");
    assert_eq!(updated[3].truck, "");

    let names = parse_sheet(
        "Driver Alpha\nDriver Beta\n",
        PasteMode::Names,
        &[],
        &settings,
    )
    .unwrap();
    assert_eq!(names.len(), 2);
    assert_eq!(names[1].name, "Driver Beta");

    // Refresh preserves locked and exception_stamp for matching driver name.
    let mut existing = parsed.clone();
    existing[0].locked = true;
    existing[0].exception_stamp = "confirmed".into();
    let refreshed = parse_sheet(table_text, PasteMode::Refresh, &existing, &settings).unwrap();
    assert!(refreshed[0].locked);
    assert_eq!(refreshed[0].exception_stamp, "confirmed");

    // Spare list formatting.
    let mut fleet = BTreeMap::new();
    fleet.insert("TRK-101".into(), make_truck("TRK-101", "MakeA", false));
    fleet.insert("SLP-201".into(), make_truck("SLP-201", "MakeB", true));
    let spare_text = format_spare_list(&fleet, &parsed, &settings);
    assert!(spare_text.contains("SLP-201"));
    assert!(!spare_text.contains("TRK-101"));
}

#[test]
fn issue_report_parses_three_sections_and_clears_missing() {
    let settings = DispatchSettings::default();
    let mut fleet = BTreeMap::new();
    fleet.insert("TRK-101".into(), make_truck("TRK-101", "MakeA", false));
    let mut old_down = make_truck("TRK-102", "MakeA", false);
    old_down.status = TruckStatus::Down;
    old_down.note = "Old brake repair".into();
    fleet.insert(old_down.id.clone(), old_down);
    let mut old_flag = make_truck("SLP-201", "MakeB", true);
    old_flag.flagged = true;
    fleet.insert(old_flag.id.clone(), old_flag);
    fleet.insert("PRI-301".into(), make_truck("PRI-301", "MakeC", true));

    let report = "\
Out of assignment
1\tTRK-101\tAwaiting inspection
Telematics / ELD
SLP-201
PRI-301
Down Trucks
";
    let (updated, changes) = parse_issue_report(report, &fleet, &settings).unwrap();
    assert_eq!(updated["TRK-101"].status, TruckStatus::OnHold);
    assert_eq!(updated["TRK-101"].note, "Awaiting inspection");
    assert_eq!(
        updated["TRK-102"].status,
        TruckStatus::Active,
        "missing down truck is cleared"
    );
    assert_eq!(updated["TRK-102"].note, "");
    assert!(updated["SLP-201"].flagged);
    assert!(updated["PRI-301"].flagged);
    assert!(changes
        .iter()
        .any(|c| c.contains("TRK-102") && c.contains("Back to Active")));
}

#[test]
fn issue_report_handles_real_sheet_quirks_and_clears_stale_entries() {
    let settings = DispatchSettings::default();
    let mut fleet = BTreeMap::new();
    for id in [
        "TRK-101", "TRK-102", "TRK-103", "TRK-104", "TRK-105", "TRK-106",
    ] {
        fleet.insert(id.to_string(), make_truck(id, "MakeA", false));
    }
    // Stale state that the report no longer lists.
    fleet.get_mut("TRK-105").unwrap().status = TruckStatus::OnHold;
    fleet.get_mut("TRK-105").unwrap().note = "Old hold".into();
    fleet.get_mut("TRK-106").unwrap().status = TruckStatus::Down;
    fleet.get_mut("TRK-106").unwrap().note = "Old repair".into();
    fleet.get_mut("TRK-102").unwrap().flagged = true;

    let report = "Out of assignment\t\t\n1\t\t\n1\tTRK-101\tAwaiting inspection\n2\t\t\n3\t\t\n4\t\t\n\\\t\t\nGeotab issues\t\t\n1\tTRK-103\t\n1\tTRK-104\t\n2\tTRK-999\t\n7\t\t\nDown Trucks\t\t\n1\tTRK-104\tBrake repair\n2\t\t\n";
    let (updated, changes) = parse_issue_report(report, &fleet, &settings).unwrap();
    assert_eq!(updated["TRK-101"].status, TruckStatus::OnHold);
    assert_eq!(updated["TRK-101"].note, "Awaiting inspection");
    assert!(updated["TRK-103"].flagged);
    assert_eq!(updated["TRK-103"].status, TruckStatus::Active);
    assert_eq!(updated["TRK-104"].status, TruckStatus::Down);
    assert!(updated["TRK-104"].flagged);
    assert_eq!(updated["TRK-104"].note, "Brake repair");
    assert_eq!(updated["TRK-105"].status, TruckStatus::Active);
    assert_eq!(updated["TRK-105"].note, "");
    assert!(!updated["TRK-105"].flagged);
    assert_eq!(updated["TRK-106"].status, TruckStatus::Active);
    assert_eq!(updated["TRK-106"].note, "");
    assert!(!updated["TRK-102"].flagged);
    assert!(changes
        .iter()
        .any(|c| c.contains("TRK-999") && c.contains("Not in Fleet")));
}

#[test]
fn legacy_v05_import_converts_fictional_fixture() {
    let legacy_json = r#"{
        "fleet": {
            "TRK-101": { "make": "MakeA", "sleep": false, "status": "Active", "geo": true, "note": "" },
            "SLP-201": { "make": "MakeB", "sleep": true, "status": "On hold", "geo": false, "note": "Service" }
        },
        "days": {
            "2026-12-20": [
                {
                    "name": "Driver Alpha",
                    "truck": "trk-101",
                    "time": "05:00",
                    "route": "Local",
                    "cycle": "OK",
                    "solo": false,
                    "lock": true,
                    "exception": ""
                }
            ]
        },
        "updated": "2026-12-20T12:00:00Z"
    }"#;

    let data = import_legacy_v05_json(legacy_json).unwrap();
    assert_eq!(data.schema_version, SCHEMA_VERSION);
    assert_eq!(data.updated_at, "2026-12-20T12:00:00Z");
    assert_eq!(data.fleet.len(), 2);
    assert!(data.fleet["TRK-101"].flagged);
    assert_eq!(data.fleet["SLP-201"].status, TruckStatus::OnHold);
    assert_eq!(data.fleet["SLP-201"].note, "Service");
    assert_eq!(data.days["2026-12-20"].rows[0].truck, "TRK-101");
    assert!(data.days["2026-12-20"].rows[0].locked);
}

#[test]
fn storage_trim_atomic_write_and_rolling_backups() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("fleet.json");
    let today = NaiveDate::from_ymd_opt(2026, 12, 26).unwrap();

    let mut data = FleetData::empty();
    data.settings.retention_days = 14;
    data.fleet
        .insert("TRK-101".into(), make_truck("TRK-101", "MakeA", false));
    data.days
        .insert("2026-12-01".into(), DaySchedule::default()); // expired
    data.days
        .insert("2026-12-12".into(), DaySchedule::default()); // exact cutoff, kept
    data.days
        .insert("2026-12-26".into(), DaySchedule::default()); // today, kept

    assert!(trim_days(&mut data, today));
    assert!(!data.days.contains_key("2026-12-01"));
    assert!(data.days.contains_key("2026-12-12"));
    assert!(data.days.contains_key("2026-12-26"));

    // Write atomically once, then save 35 times to test rolling 30-backup limit.
    write_atomic(&path, br#"{"schema_version":1,"fleet":{},"days":{}}"#).unwrap();
    for rev in 1..=35 {
        data.revision = rev;
        save_with_backup(&path, &mut data, today).unwrap();
    }

    let backups = list_backups(&path).unwrap();
    assert_eq!(backups.len(), MAX_BACKUPS);

    let current = load_fleet_data(&path).unwrap();
    assert_eq!(current.revision, 35);

    let oldest_backup = backups.last().unwrap().clone();
    let restored = restore_backup(&path, &oldest_backup).unwrap();
    assert!(restored.revision < 35);
    assert_eq!(load_fleet_data(&path).unwrap().revision, restored.revision);
}

#[test]
fn issue_report_with_options_reports_and_keeps_blocked_trucks() {
    let settings = DispatchSettings::default();
    let mut fleet = BTreeMap::new();
    for id in ["TRK-201", "TRK-202", "TRK-203"] {
        fleet.insert(id.to_string(), make_truck(id, "MakeA", false));
    }
    fleet.get_mut("TRK-201").unwrap().status = TruckStatus::OnHold;
    fleet.get_mut("TRK-201").unwrap().note = "Hold note".into();
    fleet.get_mut("TRK-202").unwrap().status = TruckStatus::Down;
    fleet.get_mut("TRK-202").unwrap().note = "Repair note".into();

    let report = "Out of assignment\t\t\n1\tTRK-203\tInspection\nDown Trucks\t\t\n";
    let keep: std::collections::HashSet<String> = ["TRK-202".to_string()].into();
    let (updated, changes, pending) =
        parse_issue_report_with_options(report, &fleet, &settings, &keep).unwrap();
    assert_eq!(pending.len(), 2);
    assert!(pending.iter().any(|p| p.id == "TRK-201"
        && p.previous_status == TruckStatus::OnHold
        && p.previous_note == "Hold note"));
    assert!(pending
        .iter()
        .any(|p| p.id == "TRK-202" && p.previous_status == TruckStatus::Down));
    assert_eq!(updated["TRK-201"].status, TruckStatus::Active);
    assert_eq!(updated["TRK-201"].note, "");
    assert_eq!(updated["TRK-202"].status, TruckStatus::Down);
    assert_eq!(updated["TRK-202"].note, "Repair note");
    assert!(changes
        .iter()
        .any(|c| c.contains("TRK-202") && c.contains("Kept")));
}

#[test]
fn carryover_date_label_detects_recent_dates_and_year_wrap() {
    let dec30 = NaiveDate::from_ymd_opt(2026, 12, 30).unwrap();
    assert_eq!(
        carryover_date_label("Solo 2 12/29", dec30).as_deref(),
        Some("12/29")
    );
    assert_eq!(carryover_date_label("Solo 2 12/30", dec30), None);
    assert_eq!(carryover_date_label("Local", dec30), None);
    assert_eq!(
        carryover_date_label("Long-haul 12/23", dec30).as_deref(),
        Some("12/23")
    );
    assert_eq!(carryover_date_label("Long-haul 12/22", dec30), None);

    let jan1 = NaiveDate::from_ymd_opt(2027, 1, 1).unwrap();
    assert_eq!(
        carryover_date_label("Solo 2 12/31", jan1).as_deref(),
        Some("12/31")
    );
    assert_eq!(carryover_date_label("Solo 2 1/1", jan1), None);
}

#[test]
fn plan_assignments_with_context_preserves_carryover_and_uses_multiday_continuity() {
    let settings = DispatchSettings {
        sleeper_reserve_count: 0,
        ..Default::default()
    };
    let board_date = NaiveDate::from_ymd_opt(2026, 12, 30).unwrap();

    let mut fleet = BTreeMap::new();
    for id in ["TRK-101", "TRK-102", "TRK-103", "SLP-301", "SLP-302"] {
        let is_sleeper = id.starts_with("SLP-");
        fleet.insert(id.to_string(), make_truck(id, "MakeA", is_sleeper));
    }

    let day_minus_1 = vec![AssignmentRow::new(
        "Driver Alpha",
        "TRK-102",
        "05:00",
        "Local",
        &settings,
    )];
    let day_minus_2 = vec![AssignmentRow::new(
        "Driver Beta",
        "TRK-103",
        "05:30",
        "Local",
        &settings,
    )];
    let day_minus_3 = vec![AssignmentRow::new(
        "Driver Gamma",
        "TRK-101",
        "06:00",
        "Local",
        &settings,
    )];
    let recent: [&[AssignmentRow]; 3] = [&day_minus_1, &day_minus_2, &day_minus_3];

    let rows = vec![
        AssignmentRow::new(
            "Driver Carry",
            "SLP-301",
            "04:00",
            "Solo 2 12/29",
            &settings,
        ),
        AssignmentRow::new("Driver Alpha", "", "05:00", "Local", &settings),
        AssignmentRow::new("Driver Beta", "", "05:30", "Local", &settings),
        AssignmentRow::new("Driver Gamma", "", "06:00", "Local", &settings),
        AssignmentRow::new("Driver Solo", "", "07:00", "Solo 2 12/30", &settings),
    ];

    let planned =
        plan_assignments_with_context(&rows, &fleet, &recent, &settings, false, Some(board_date));

    // Carry-over row is untouched even with fill_gaps=false.
    assert_eq!(planned[0].truck, "SLP-301");
    // Drivers stay in their trucks from 1, 2, and 3 days ago.
    assert_eq!(planned[1].truck, "TRK-102");
    assert_eq!(planned[2].truck, "TRK-103");
    assert_eq!(planned[3].truck, "TRK-101");
    // Carry-over sleeper SLP-301 is excluded from today's Solo 2 row.
    assert_eq!(planned[4].truck, "SLP-302");
    assert!(!free_spares(&planned, &fleet).contains(&"SLP-301".to_string()));
}

#[test]
fn validate_issues_for_date_flags_duplicate_carryover() {
    let settings = DispatchSettings::default();
    let board_date = NaiveDate::from_ymd_opt(2026, 12, 30).unwrap();
    let mut fleet = BTreeMap::new();
    fleet.insert("SLP-301".into(), make_truck("SLP-301", "MakeA", true));

    let rows = vec![
        AssignmentRow::new(
            "Driver Alpha",
            "SLP-301",
            "04:00",
            "Solo 2 12/29",
            &settings,
        ),
        AssignmentRow::new("Driver Beta", "SLP-301", "19:00", "Standard", &settings),
    ];

    let issues = validate_issues_for_date(&rows, &fleet, &settings, Some(board_date));
    assert!(issues[0]
        .iter()
        .any(|i| i.severity == IssueSeverity::Error && i.code == "duplicate_carryover"));
    assert!(issues[1]
        .iter()
        .any(|i| i.severity == IssueSeverity::Error && i.code == "duplicate_carryover"));
}

#[test]
fn pinned_status_trucks_stay_blocked_without_reactivation_prompt() {
    let settings = DispatchSettings::default();
    let mut fleet = BTreeMap::new();
    for id in ["TRK-101", "TRK-102", "TRK-103"] {
        fleet.insert(id.to_string(), make_truck(id, "MakeA", false));
    }

    let t1 = fleet.get_mut("TRK-101").unwrap();
    t1.status = TruckStatus::Down;
    t1.note = "Engine wait".into();
    t1.pinned_status = true;

    let t2 = fleet.get_mut("TRK-102").unwrap();
    t2.status = TruckStatus::OnHold;
    t2.note = "Permit hold".into();
    t2.pinned_status = false;

    let report = "Out of assignment\t\t\n1\tTRK-103\tSafety check\nGeotab issues\t\t\n1\tTRK-103\t\n1\tTRK-999\t\nDown Trucks\t\t\n";
    let (updated, changes, pending, counts) =
        parse_issue_report_detailed(report, &fleet, &settings, &std::collections::HashSet::new())
            .unwrap();

    // Pinned TRK-101 stays Down with note untouched and is NOT in pending reactivations.
    assert_eq!(updated["TRK-101"].status, TruckStatus::Down);
    assert_eq!(updated["TRK-101"].note, "Engine wait");
    assert!(pending.iter().all(|p| p.id != "TRK-101"));
    assert!(changes
        .iter()
        .any(|c| c.contains("TRK-101") && c.contains("Pinned Down (kept automatically)")));

    // Unpinned TRK-102 still prompts for reactivation.
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].id, "TRK-102");
    assert_eq!(updated["TRK-102"].status, TruckStatus::Active);

    // Counts reflect unique listed trucks, unknowns, and pinned kept.
    assert_eq!(counts.on_hold_count, 1);
    assert_eq!(counts.down_count, 0);
    assert_eq!(counts.flagged_count, 1);
    assert_eq!(counts.unknown_count, 1);
    assert_eq!(counts.pinned_kept_count, 1);
}

#[test]
fn hidden_issue_codes_suppress_warnings_but_keep_hard_errors() {
    let settings = DispatchSettings {
        sleeper_reserve_count: 2,
        hidden_issue_codes: vec!["sleeper_reserve_low".into(), "flagged_unit".into()],
        ..Default::default()
    };

    let mut fleet = BTreeMap::new();
    let mut slp = make_truck("SLP-201", "MakeA", true);
    slp.flagged = true;
    fleet.insert(slp.id.clone(), slp);

    let mut down_truck = make_truck("TRK-301", "MakeB", false);
    down_truck.status = TruckStatus::Down;
    fleet.insert(down_truck.id.clone(), down_truck);

    let rows = vec![
        AssignmentRow::new("Driver Alpha", "SLP-201", "06:00", "Standard", &settings),
        AssignmentRow::new("Driver Beta", "TRK-301", "06:30", "Standard", &settings),
    ];

    let issues = validate_issues_for_date(&rows, &fleet, &settings, None);
    assert!(
        issues[0].is_empty(),
        "expected sleeper_reserve_low and flagged_unit to be suppressed, got {:?}",
        issues[0]
    );
    assert!(issues[1]
        .iter()
        .any(|i| i.severity == IssueSeverity::Error && i.code == "truck_unavailable"));
}

#[test]
fn assignment_row_alert_muted_defaults_false_and_roundtrips() {
    let legacy_json =
        r#"{"name":"Alex Morgan","truck":"770001","time":"08:00","route":"Route A1"}"#;
    let parsed: AssignmentRow = serde_json::from_str(legacy_json).expect("deserialize legacy row");
    assert!(!parsed.alert_muted);

    let mut muted = parsed.clone();
    muted.alert_muted = true;
    let serialized = serde_json::to_string(&muted).expect("serialize muted row");
    let roundtrip: AssignmentRow = serde_json::from_str(&serialized).expect("roundtrip muted row");
    assert!(roundtrip.alert_muted);
}

#[test]
fn hidden_issue_codes_can_hide_error_codes_and_aliases() {
    let settings = DispatchSettings {
        priority_requires_sleeper: true,
        hidden_issue_codes: vec![
            "truck_unavailable".into(),
            "sleeper_required".into(),
            "duplicate_truck".into(),
        ],
        ..Default::default()
    };

    let mut fleet = BTreeMap::new();
    let mut down_truck = make_truck("TRK-301", "MakeA", false);
    down_truck.status = TruckStatus::Down;
    fleet.insert(down_truck.id.clone(), down_truck);

    let rows = vec![
        AssignmentRow::new("Driver Alpha", "TRK-301", "06:00", "Solo 2", &settings),
        AssignmentRow::new("Driver Beta", "TRK-301", "09:00", "Standard", &settings),
    ];

    let issues = validate_issues_for_date(&rows, &fleet, &settings, None);
    assert!(
        issues[0].is_empty(),
        "expected error codes and duplicate alias to be removed, got {:?}",
        issues[0]
    );
    assert!(
        issues[1].is_empty(),
        "expected error codes and duplicate alias to be removed, got {:?}",
        issues[1]
    );
}

#[test]
fn custom_alert_severity_order_sorts_row_issues() {
    let settings = DispatchSettings {
        priority_requires_sleeper: true,
        alert_severity_order: vec![
            "flagged_unit".into(),
            "sleeper_required".into(),
            "duplicate_truck".into(),
        ],
        ..Default::default()
    };

    let mut fleet = BTreeMap::new();
    let mut day_cab = make_truck("TRK-101", "MakeA", false);
    day_cab.flagged = true;
    fleet.insert(day_cab.id.clone(), day_cab);

    let rows = vec![
        AssignmentRow::new("Driver Alpha", "TRK-101", "06:00", "Solo 2", &settings),
        AssignmentRow::new("Driver Beta", "TRK-101", "10:00", "Standard", &settings),
    ];

    let issues = validate_issues_for_date(&rows, &fleet, &settings, None);
    let codes: Vec<&str> = issues[0].iter().map(|i| i.code.as_str()).collect();
    assert_eq!(
        codes,
        vec![
            "flagged_unit",
            "sleeper_required",
            "duplicate_outside_window"
        ]
    );
}

#[test]
fn dispatch_settings_alert_fields_default_and_roundtrip() {
    let legacy_json = r#"{"primary_tour_label":"Day"}"#;
    let parsed: DispatchSettings =
        serde_json::from_str(legacy_json).expect("deserialize legacy settings");
    assert!(parsed.alert_severity_order.is_empty());
    assert!(parsed.alert_colors.is_empty());

    let mut custom = parsed.clone();
    custom.alert_severity_order = vec!["flagged_unit".into(), "unassigned".into()];
    custom
        .alert_colors
        .insert("flagged_unit".into(), "purple".into());
    let json = serde_json::to_string(&custom).expect("serialize settings");
    let roundtrip: DispatchSettings = serde_json::from_str(&json).expect("roundtrip settings");
    assert_eq!(roundtrip.alert_severity_order, custom.alert_severity_order);
    assert_eq!(roundtrip.alert_colors, custom.alert_colors);
}

#[test]
fn evening_trucks_skip_next_morning_and_prefer_afternoon_when_spares_exist() {
    let settings = DispatchSettings {
        sleeper_reserve_count: 0,
        ..Default::default()
    };
    let board_date = NaiveDate::from_ymd_opt(2026, 12, 30).unwrap();

    let mut fleet = BTreeMap::new();
    for id in ["770101", "770102", "770103"] {
        fleet.insert(id.to_string(), make_truck(id, "MakeA", false));
    }

    // Yesterday: Maya Brooks ran 770101 in the evening (5:30 PM -> >= 17:00).
    // 770102 ran morning; 770103 sat idle as a rested spare.
    let yesterday = vec![
        AssignmentRow::new("Maya Brooks", "770101", "5:30 PM", "Standard", &settings),
        AssignmentRow::new("Elliot Hayes", "770102", "06:00", "Standard", &settings),
    ];
    let recent: [&[AssignmentRow]; 1] = [&yesterday];

    // Today: Maya Brooks is scheduled in the morning (06:30), Nora Bennett in the afternoon (13:00).
    // Even though Maya drove 770101 yesterday, evening turnaround penalty (+350_000) beats
    // continuity (-180_000), so Maya gets a rested truck and 770101 prefers the afternoon slot.
    let today = vec![
        AssignmentRow::new("Maya Brooks", "", "06:30", "Standard", &settings),
        AssignmentRow::new("Nora Bennett", "", "13:00", "Standard", &settings),
    ];

    let planned =
        plan_assignments_with_context(&today, &fleet, &recent, &settings, false, Some(board_date));

    assert_ne!(
        planned[0].truck, "770101",
        "evening truck 770101 should skip next-morning departure when rested spares exist"
    );
    assert_eq!(
        planned[1].truck, "770101",
        "evening truck 770101 should be preferred for the afternoon departure"
    );
    assert!(!planned[0].truck.is_empty());
}

#[test]
fn evening_trucks_still_cover_morning_when_yard_has_no_rested_spares() {
    let settings = DispatchSettings {
        sleeper_reserve_count: 0,
        ..Default::default()
    };
    let board_date = NaiveDate::from_ymd_opt(2026, 12, 30).unwrap();

    let mut fleet = BTreeMap::new();
    fleet.insert("770101".into(), make_truck("770101", "MakeA", false));

    let yesterday = vec![AssignmentRow::new(
        "Caleb Foster",
        "770101",
        "18:15",
        "Standard",
        &settings,
    )];
    let recent: [&[AssignmentRow]; 1] = [&yesterday];

    let today = vec![AssignmentRow::new(
        "Caleb Foster",
        "",
        "06:00",
        "Standard",
        &settings,
    )];

    let planned =
        plan_assignments_with_context(&today, &fleet, &recent, &settings, false, Some(board_date));

    assert_eq!(
        planned[0].truck, "770101",
        "morning driver must still be assigned the evening truck when no rested spare exists"
    );
}
