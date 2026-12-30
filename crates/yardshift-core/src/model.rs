use chrono::{Datelike, NaiveDate};
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fmt;

pub const SCHEMA_VERSION: u32 = 1;

/// Canonical default alert severity ordering (index 0 = highest severity).
pub const DEFAULT_ALERT_SEVERITY_ORDER: &[&str] = &[
    "truck_unavailable",
    "unknown_truck",
    "duplicate_carryover",
    "duplicate_truck",
    "sleeper_required",
    "rule_disallowed_make",
    "rule_excluded_prefix",
    "rule_day_cab_only",
    "unassigned",
    "sleeper_reserve_low",
    "flagged_unit",
    "preferred_unit_conflict",
    "duplicate_reuse_ok",
];

/// Normalizes text for case-insensitive, whitespace-collapsed matching.
pub fn normalize_key(input: &str) -> String {
    input
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

/// Scans `route` for a `M/D` or `MM/DD` date token (bounded by non-digits) that falls
/// 1..=7 days before `board_date`. Returns the normalized `"M/D"` label if found.
pub fn carryover_date_label(route: &str, board_date: NaiveDate) -> Option<String> {
    let bytes = route.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'/' && i > 0 && i + 1 < bytes.len() {
            // Collect 1..=2 digits before '/'
            let mut m_start = i;
            while m_start > 0 && bytes[m_start - 1].is_ascii_digit() {
                m_start -= 1;
            }
            let m_len = i - m_start;

            // Collect 1..=2 digits after '/'
            let mut d_end = i + 1;
            while d_end < bytes.len() && bytes[d_end].is_ascii_digit() {
                d_end += 1;
            }
            let d_len = d_end - (i + 1);

            let prev_ok = m_start == 0 || !bytes[m_start - 1].is_ascii_digit();
            let next_ok = d_end == bytes.len() || !bytes[d_end].is_ascii_digit();

            if (1..=2).contains(&m_len) && (1..=2).contains(&d_len) && prev_ok && next_ok {
                if let (Ok(m), Ok(d)) = (
                    route[m_start..i].parse::<u32>(),
                    route[i + 1..d_end].parse::<u32>(),
                ) {
                    if (1..=12).contains(&m) && (1..=31).contains(&d) {
                        let year = if m == 12 && board_date.month() == 1 {
                            board_date.year() - 1
                        } else {
                            board_date.year()
                        };
                        if let Some(parsed) = NaiveDate::from_ymd_opt(year, m, d) {
                            let diff = board_date.signed_duration_since(parsed).num_days();
                            if (1..=7).contains(&diff) {
                                return Some(format!("{m}/{d}"));
                            }
                        }
                    }
                }
            }
            i = d_end;
            continue;
        }
        i += 1;
    }
    None
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
pub enum TruckStatus {
    #[default]
    Active,
    #[serde(alias = "On hold", alias = "on_hold", alias = "on hold")]
    OnHold,
    #[serde(alias = "down")]
    Down,
}

impl fmt::Display for TruckStatus {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            TruckStatus::Active => write!(f, "Active"),
            TruckStatus::OnHold => write!(f, "On hold"),
            TruckStatus::Down => write!(f, "Down"),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Truck {
    pub id: String,
    #[serde(default)]
    pub make: String,
    #[serde(default)]
    pub is_sleeper: bool,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub status: TruckStatus,
    #[serde(default)]
    pub flagged: bool,
    #[serde(default)]
    pub pinned_status: bool,
    #[serde(default)]
    pub note: String,
    #[serde(default)]
    pub updated_rev: u64,
}

impl Truck {
    pub fn new(id: impl Into<String>, make: impl Into<String>, is_sleeper: bool) -> Self {
        Self {
            id: id.into().trim().to_uppercase(),
            make: make.into().trim().to_string(),
            is_sleeper,
            tags: Vec::new(),
            status: TruckStatus::Active,
            flagged: false,
            pinned_status: false,
            note: String::new(),
            updated_rev: 0,
        }
    }

    /// Returns true if the truck ID starts with `token` or any tag equals `token` (case-insensitive).
    pub fn matches_tag_or_prefix(&self, token: &str) -> bool {
        let needle = token.trim().to_lowercase();
        if needle.is_empty() {
            return false;
        }
        if self.id.to_lowercase().starts_with(&needle) {
            return true;
        }
        self.tags.iter().any(|t| t.trim().to_lowercase() == needle)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct DriverRule {
    pub driver_name: String,
    #[serde(default)]
    pub allowed_makes: Vec<String>,
    #[serde(default)]
    pub preferred_unit: Option<String>,
    #[serde(default)]
    pub exclude_prefixes: Vec<String>,
    #[serde(default)]
    pub exclude_sleeper_on_primary: bool,
    #[serde(default)]
    pub priority_rank: i32,
}

impl DriverRule {
    pub fn matches_name(&self, name: &str) -> bool {
        !self.driver_name.trim().is_empty()
            && normalize_key(&self.driver_name) == normalize_key(name)
    }

    pub fn normalized_preferred_unit(&self) -> Option<String> {
        self.preferred_unit
            .as_deref()
            .map(|u| u.trim().to_uppercase())
            .filter(|u| !u.is_empty())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct DispatchSettings {
    pub primary_tour_label: String,
    pub priority_tour_label: String,
    pub priority_tour_match_regex: String,
    pub priority_requires_sleeper: bool,
    pub preferred_priority_tag_or_prefix: String,
    pub sleeper_reserve_count: usize,
    pub issue_flag_label: String,
    pub reuse_hour_pairs: Vec<(u8, u8)>,
    pub retention_days: u32,
    pub driver_rules: Vec<DriverRule>,
    pub ntfy_enabled: bool,
    pub ntfy_server_url: String,
    pub ntfy_topic: String,
    pub ntfy_priority: u8,
    pub ntfy_lead_minutes: u16,
    pub ntfy_timezone: String,
    pub hidden_issue_codes: Vec<String>,
    #[serde(default)]
    pub alert_severity_order: Vec<String>,
    #[serde(default)]
    pub alert_colors: BTreeMap<String, String>,
}

impl Default for DispatchSettings {
    fn default() -> Self {
        Self {
            primary_tour_label: "Standard".to_string(),
            priority_tour_label: "Long-haul / Sleeper".to_string(),
            priority_tour_match_regex: r"(?i)solo\s*2|long[- ]?haul|sleeper".to_string(),
            priority_requires_sleeper: true,
            preferred_priority_tag_or_prefix: String::new(),
            sleeper_reserve_count: 2,
            issue_flag_label: "Telematics / ELD".to_string(),
            reuse_hour_pairs: vec![(4, 19), (4, 21), (4, 23)],
            retention_days: 14,
            driver_rules: Vec::new(),
            ntfy_enabled: false,
            ntfy_server_url: "https://ntfy.sh".to_string(),
            ntfy_topic: String::new(),
            ntfy_priority: 5,
            ntfy_lead_minutes: 0,
            ntfy_timezone: "America/Chicago".to_string(),
            hidden_issue_codes: Vec::new(),
            alert_severity_order: Vec::new(),
            alert_colors: BTreeMap::new(),
        }
    }
}

impl DispatchSettings {
    pub fn is_priority_tour(&self, route: &str) -> bool {
        let pattern = self.priority_tour_match_regex.trim();
        if pattern.is_empty() || route.trim().is_empty() {
            return false;
        }
        Regex::new(pattern)
            .map(|re| re.is_match(route.trim()))
            .unwrap_or(false)
    }

    pub fn find_driver_rule(&self, driver_name: &str) -> Option<&DriverRule> {
        self.driver_rules
            .iter()
            .find(|r| r.matches_name(driver_name))
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct AssignmentRow {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub truck: String,
    #[serde(default)]
    pub time: String,
    #[serde(default)]
    pub cycle: String,
    #[serde(default)]
    pub route: String,
    #[serde(default)]
    pub priority_tour: bool,
    #[serde(default)]
    pub locked: bool,
    #[serde(default)]
    pub exception_stamp: String,
    #[serde(default)]
    pub alert_muted: bool,
}

impl AssignmentRow {
    pub fn new(
        name: impl Into<String>,
        truck: impl Into<String>,
        time: impl Into<String>,
        route: impl Into<String>,
        settings: &DispatchSettings,
    ) -> Self {
        let name = name.into();
        let truck = truck.into().trim().to_uppercase();
        let time = time.into();
        let route = route.into();
        let priority_tour = settings.is_priority_tour(&route);
        Self {
            name,
            truck,
            time,
            cycle: String::new(),
            route,
            priority_tour,
            locked: false,
            exception_stamp: String::new(),
            alert_muted: false,
        }
    }

    pub fn blank() -> Self {
        Self::default()
    }

    pub fn is_active(&self) -> bool {
        !self.name.trim().is_empty()
            || !self.truck.trim().is_empty()
            || !self.time.trim().is_empty()
            || !self.route.trim().is_empty()
    }

    /// Parses time strings such as `04:30`, `4:30 AM`, `19:00:00`, `11:15pm` into hour `0..=23`.
    pub fn parsed_hour(&self) -> Option<u8> {
        let re = Regex::new(r"(?i)^\s*(\d{1,2}):([0-5]\d)(?::\d{2})?\s*(am|pm)?\s*$").ok()?;
        let caps = re.captures(&self.time)?;
        let h: u8 = caps.get(1)?.as_str().parse().ok()?;
        if let Some(meridiem) = caps.get(3) {
            if !(1..=12).contains(&h) {
                return None;
            }
            let pm = meridiem.as_str().eq_ignore_ascii_case("pm");
            Some((h % 12) + if pm { 12 } else { 0 })
        } else if h < 24 {
            Some(h)
        } else {
            None
        }
    }

    /// Deterministic snapshot used to confirm an explicit manual exception on this row.
    pub fn stamp(&self) -> String {
        serde_json::json!([
            self.name,
            self.truck,
            self.time,
            self.route,
            self.priority_tour
        ])
        .to_string()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct DaySchedule {
    #[serde(default)]
    pub rows: Vec<AssignmentRow>,
    #[serde(default)]
    pub updated_rev: u64,
    #[serde(default)]
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FleetData {
    #[serde(default = "default_schema_version")]
    pub schema_version: u32,
    #[serde(default)]
    pub revision: u64,
    #[serde(default)]
    pub updated_by: String,
    #[serde(default)]
    pub updated_at: String,
    #[serde(default)]
    pub settings: DispatchSettings,
    #[serde(default)]
    pub fleet: BTreeMap<String, Truck>,
    #[serde(default)]
    pub days: BTreeMap<String, DaySchedule>,
    /// Names confirmed by saved assignments, retained independently of history.
    #[serde(default)]
    pub driver_names: Vec<String>,
    #[serde(default)]
    pub issues_updated_at: String,
}

fn default_schema_version() -> u32 {
    SCHEMA_VERSION
}

impl Default for FleetData {
    fn default() -> Self {
        Self::empty()
    }
}

impl FleetData {
    /// Creates an empty-first fleet dataset with no trucks, no schedules, and generic defaults.
    pub fn empty() -> Self {
        Self {
            schema_version: SCHEMA_VERSION,
            revision: 0,
            updated_by: String::new(),
            updated_at: String::new(),
            settings: DispatchSettings::default(),
            fleet: BTreeMap::new(),
            days: BTreeMap::new(),
            driver_names: Vec::new(),
            issues_updated_at: String::new(),
        }
    }
}
