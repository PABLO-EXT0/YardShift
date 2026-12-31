use std::time::Duration;

use yardshift_core::AssignmentRow;

pub const DEFAULT_NTFY_SERVER: &str = "https://ntfy.sh";
pub const DEFAULT_NTFY_TIMEZONE: &str = "America/Chicago";

/// Resolves the current schedule date (`YYYY-MM-DD`), minute-of-day (`0..1439`),
/// and timezone abbreviation for a given UTC instant and configured timezone name.
///
/// - `"local"` (case-insensitive) uses the system's local timezone and returns `""` for the abbreviation.
/// - Blank or invalid names default to `America/Chicago`.
pub fn resolve_schedule_clock(
    utc_now: chrono::DateTime<chrono::Utc>,
    tz_name: &str,
) -> (String, i32, String) {
    use chrono::Timelike;

    let trimmed = tz_name.trim();
    if trimmed.eq_ignore_ascii_case("local") {
        let local = utc_now.with_timezone(&chrono::Local);
        return (
            local.format("%Y-%m-%d").to_string(),
            (local.hour() * 60 + local.minute()) as i32,
            String::new(),
        );
    }

    let tz: chrono_tz::Tz = trimmed
        .parse::<chrono_tz::Tz>()
        .unwrap_or(chrono_tz::America::Chicago);
    let dt = utc_now.with_timezone(&tz);
    (
        dt.format("%Y-%m-%d").to_string(),
        (dt.hour() * 60 + dt.minute()) as i32,
        dt.format("%Z").to_string(),
    )
}

/// Parses `16:15`, `4:15 PM`, `4:15pm`, `16:15:00`, `1615` into `(hour, minute)`.
pub fn parse_requested_time_hm(raw: &str) -> Option<(u32, u32)> {
    let s = raw.trim().to_lowercase();
    let (body, meridiem) = if let Some(b) = s.strip_suffix("am") {
        (b.trim(), Some(false))
    } else if let Some(b) = s.strip_suffix("pm") {
        (b.trim(), Some(true))
    } else {
        (s.as_str(), None)
    };
    if body.is_empty() || !body.chars().all(|c| c.is_ascii_digit() || c == ':') {
        return None;
    }
    let (h, m): (u32, u32) = if body.contains(':') {
        let parts: Vec<&str> = body.split(':').collect();
        if parts.len() < 2 || parts.len() > 3 {
            return None;
        }
        if parts.iter().any(|p| p.is_empty() || p.len() > 2) {
            return None;
        }
        if let Some(sec) = parts.get(2) {
            if sec.parse::<u32>().ok()? > 59 {
                return None;
            }
        }
        (parts[0].parse().ok()?, parts[1].parse().ok()?)
    } else {
        if body.len() != 4 {
            return None;
        }
        (body[..2].parse().ok()?, body[2..].parse().ok()?)
    };
    if m > 59 {
        return None;
    }
    match meridiem {
        Some(pm) => {
            if !(1..=12).contains(&h) {
                return None;
            }
            Some(((h % 12) + if pm { 12 } else { 0 }, m))
        }
        None => (h <= 23).then_some((h, m)),
    }
}

pub fn validate_ntfy_target(server_url: &str, topic: &str) -> Result<String, String> {
    let server = server_url.trim();
    let server = if server.is_empty() {
        DEFAULT_NTFY_SERVER
    } else {
        server
    };
    if !(server.starts_with("http://") || server.starts_with("https://")) {
        return Err("ntfy server URL must start with http:// or https://".to_string());
    }
    let server = server.trim_end_matches('/');
    let topic = topic.trim();
    if topic.is_empty() {
        return Err("ntfy topic is required".to_string());
    }
    if topic
        .chars()
        .any(|c| c.is_whitespace() || c.is_control() || matches!(c, '/' | '\\' | '?' | '#'))
    {
        return Err("ntfy topic contains invalid characters".to_string());
    }
    Ok(format!("{server}/{topic}"))
}

pub fn format_arrival_body(row: &AssignmentRow) -> String {
    format_arrival_body_with_tz(row, "", "")
}

pub fn format_arrival_body_with_tz(row: &AssignmentRow, tz_abbr: &str, local_hhmm: &str) -> String {
    let time_str = row.time.trim();
    let tz = tz_abbr.trim();
    let local = local_hhmm.trim();
    let mut body = if tz.is_empty() {
        format!("{} is expected at {time_str}", row.name.trim())
    } else {
        let schedule_hhmm =
            parse_requested_time_hm(time_str).map(|(h, m)| format!("{h:02}:{m:02}"));
        let mut s = format!("{} is expected at {time_str} {tz}", row.name.trim());
        if !local.is_empty() && schedule_hhmm.as_deref() != Some(local) {
            s.push_str(&format!(" ({local} your time)"));
        }
        s
    };
    let truck = row.truck.trim();
    let route = row.route.trim();
    let mut parts = Vec::new();
    if !truck.is_empty() {
        parts.push(format!("Truck {truck}"));
    }
    if !route.is_empty() {
        parts.push(route.to_string());
    }
    if !parts.is_empty() {
        body.push_str(&format!(" ({})", parts.join(" · ")));
    }
    body
}

pub async fn send_ntfy_push(
    server_url: &str,
    topic: &str,
    title: &str,
    body: &str,
    priority: u8,
) -> Result<(), String> {
    let url = validate_ntfy_target(server_url, topic)?;
    let priority = priority.clamp(1, 5);
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()
        .map_err(|e| format!("ntfy client error: {e}"))?;
    let mut last_err = String::new();
    for attempt in 0..2 {
        if attempt > 0 {
            tokio::time::sleep(Duration::from_secs(2)).await;
        }
        let res = client
            .post(&url)
            .header("Title", title)
            .header("Priority", priority.to_string())
            .header("Tags", "truck,bell")
            .body(body.to_string())
            .send()
            .await;
        match res {
            Ok(resp) if resp.status().is_success() => return Ok(()),
            Ok(resp) => return Err(format!("ntfy returned HTTP {}", resp.status())),
            Err(e) => last_err = format!("ntfy request failed: {e}"),
        }
    }
    Err(last_err)
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub fn spawn_arrival_watcher(app_handle: tauri::AppHandle) {
    use std::collections::HashSet;

    use chrono::{Local, Utc};
    use tauri::Manager;

    use crate::state::AppState;

    tauri::async_runtime::spawn(async move {
        let mut sent: HashSet<(String, usize, String, String)> = HashSet::new();
        let mut current_date_key = String::new();
        loop {
            tokio::time::sleep(Duration::from_secs(15)).await;
            let utc_now = Utc::now();
            let settings = {
                let state = app_handle.state::<AppState>();
                let Ok(inner) = state.lock_inner() else {
                    continue;
                };
                if inner.team.is_some() {
                    continue;
                }
                inner.data.settings.clone()
            };
            let (today, now_min, tz_abbr) =
                resolve_schedule_clock(utc_now, &settings.ntfy_timezone);
            let local_hhmm = utc_now.with_timezone(&Local).format("%H:%M").to_string();
            let date_key = format!("{today}@{}", settings.ntfy_timezone.trim());
            let first_tick = date_key != current_date_key;
            if first_tick {
                sent.clear();
                current_date_key = date_key;
            }

            let rows = {
                let state = app_handle.state::<AppState>();
                let Ok(inner) = state.lock_inner() else {
                    continue;
                };
                if inner.team.is_some() {
                    continue;
                }
                inner
                    .data
                    .days
                    .get(&today)
                    .map(|d| d.rows.clone())
                    .unwrap_or_default()
            };
            if !settings.ntfy_enabled || settings.ntfy_topic.trim().is_empty() {
                // Still skip past rows so enabling mid-day does not spam.
                if first_tick {
                    mark_past(&rows, &settings, now_min, &today, &mut sent);
                }
                continue;
            }

            let today_naive = chrono::NaiveDate::parse_from_str(&today, "%Y-%m-%d").ok();
            let lead = settings.ntfy_lead_minutes as i32;
            for (idx, row) in rows.iter().enumerate() {
                if !should_alert_row(row, today_naive) {
                    continue;
                }
                let Some((h, m)) = parse_requested_time_hm(&row.time) else {
                    continue;
                };
                let target = ((h * 60 + m) as i32 - lead).max(0);
                let key = (
                    today.clone(),
                    idx,
                    row.name.trim().to_lowercase(),
                    row.time.trim().to_lowercase(),
                );
                if sent.contains(&key) {
                    continue;
                }
                let due = if first_tick {
                    if target < now_min - 1 {
                        sent.insert(key);
                        continue;
                    }
                    target <= now_min
                } else {
                    target <= now_min && now_min <= target + 5
                };
                if !due {
                    continue;
                }
                sent.insert(key);
                let server = settings.ntfy_server_url.clone();
                let topic = settings.ntfy_topic.clone();
                let prio = settings.ntfy_priority;
                let body = format_arrival_body_with_tz(row, &tz_abbr, &local_hhmm);
                let title = "Driver arriving".to_string();
                tauri::async_runtime::spawn(async move {
                    if let Err(e) = send_ntfy_push(&server, &topic, &title, &body, prio).await {
                        eprintln!("ntfy: {e}");
                    }
                });
            }
        }
    });
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn should_alert_row(row: &AssignmentRow, today_naive: Option<chrono::NaiveDate>) -> bool {
    if !row.is_active() || row.name.trim().is_empty() || row.alert_muted {
        return false;
    }
    if today_naive
        .and_then(|d| yardshift_core::carryover_date_label(&row.route, d))
        .is_some()
    {
        return false;
    }
    true
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn mark_past(
    rows: &[AssignmentRow],
    settings: &yardshift_core::DispatchSettings,
    now_min: i32,
    today: &str,
    sent: &mut std::collections::HashSet<(String, usize, String, String)>,
) {
    let today_naive = chrono::NaiveDate::parse_from_str(today, "%Y-%m-%d").ok();
    let lead = settings.ntfy_lead_minutes as i32;
    for (idx, row) in rows.iter().enumerate() {
        if row.alert_muted {
            continue;
        }
        if today_naive
            .and_then(|d| yardshift_core::carryover_date_label(&row.route, d))
            .is_some()
        {
            continue;
        }
        if let Some((h, m)) = parse_requested_time_hm(&row.time) {
            let target = ((h * 60 + m) as i32 - lead).max(0);
            if target < now_min - 1 {
                sent.insert((
                    today.to_string(),
                    idx,
                    row.name.trim().to_lowercase(),
                    row.time.trim().to_lowercase(),
                ));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_times() {
        assert_eq!(parse_requested_time_hm("16:15"), Some((16, 15)));
        assert_eq!(parse_requested_time_hm("4:15"), Some((4, 15)));
        assert_eq!(parse_requested_time_hm("04:05"), Some((4, 5)));
        assert_eq!(parse_requested_time_hm("4:15 PM"), Some((16, 15)));
        assert_eq!(parse_requested_time_hm("4:15pm"), Some((16, 15)));
        assert_eq!(parse_requested_time_hm("12:00 AM"), Some((0, 0)));
        assert_eq!(parse_requested_time_hm("12:30 PM"), Some((12, 30)));
        assert_eq!(parse_requested_time_hm("16:15:00"), Some((16, 15)));
        assert_eq!(parse_requested_time_hm("1615"), Some((16, 15)));
    }

    #[test]
    fn rejects_bad_times() {
        for bad in [
            "", "abc", "24:00", "12:60", "13:00 PM", "0:30 AM", "16", "4:5:", "99",
        ] {
            assert_eq!(parse_requested_time_hm(bad), None, "{bad}");
        }
    }

    #[test]
    fn validates_target() {
        assert_eq!(
            validate_ntfy_target("https://example.org/", "abc").unwrap(),
            "https://example.org/abc"
        );
        assert_eq!(
            validate_ntfy_target("  ", "abc").unwrap(),
            "https://ntfy.sh/abc"
        );
        assert!(validate_ntfy_target("", "").is_err());
        assert!(validate_ntfy_target("", "a/b").is_err());
        assert!(validate_ntfy_target("", "a b").is_err());
        assert!(validate_ntfy_target("ftp://x", "abc").is_err());
    }

    #[test]
    fn formats_body() {
        let mut row = AssignmentRow {
            name: "Sam".into(),
            time: "16:15".into(),
            ..Default::default()
        };
        assert_eq!(format_arrival_body(&row), "Sam is expected at 16:15");
        row.truck = "T12".into();
        assert_eq!(
            format_arrival_body(&row),
            "Sam is expected at 16:15 (Truck T12)"
        );
        row.route = "Long-haul".into();
        assert_eq!(
            format_arrival_body(&row),
            "Sam is expected at 16:15 (Truck T12 · Long-haul)"
        );
    }

    #[test]
    fn formats_body_with_tz() {
        let row = AssignmentRow {
            name: "Sam".into(),
            time: "16:15".into(),
            truck: "T12".into(),
            route: "Long-haul".into(),
            ..Default::default()
        };
        assert_eq!(
            format_arrival_body_with_tz(&row, "CST", "00:15"),
            "Sam is expected at 16:15 CST (00:15 your time) (Truck T12 · Long-haul)"
        );
        assert_eq!(
            format_arrival_body_with_tz(&row, "CST", "16:15"),
            "Sam is expected at 16:15 CST (Truck T12 · Long-haul)"
        );
        assert_eq!(
            format_arrival_body_with_tz(&row, "", "00:15"),
            "Sam is expected at 16:15 (Truck T12 · Long-haul)"
        );
    }

    #[test]
    fn resolves_schedule_clock_dst_and_fallback() {
        use chrono::TimeZone;

        // Winter CST (UTC-6): 2026-12-27 22:15 UTC -> 16:15 CST
        let winter_utc = chrono::Utc
            .with_ymd_and_hms(2026, 12, 27, 22, 15, 0)
            .unwrap();
        assert_eq!(
            resolve_schedule_clock(winter_utc, "America/Chicago"),
            ("2026-12-27".to_string(), 16 * 60 + 15, "CST".to_string())
        );

        // Summer CDT (UTC-5): 2026-07-15 21:15 UTC -> 16:15 CDT
        let summer_utc = chrono::Utc
            .with_ymd_and_hms(2026, 7, 15, 21, 15, 0)
            .unwrap();
        assert_eq!(
            resolve_schedule_clock(summer_utc, "America/Chicago"),
            ("2026-07-15".to_string(), 16 * 60 + 15, "CDT".to_string())
        );

        // Blank and invalid timezone names default to America/Chicago
        assert_eq!(
            resolve_schedule_clock(winter_utc, ""),
            ("2026-12-27".to_string(), 16 * 60 + 15, "CST".to_string())
        );
        assert_eq!(
            resolve_schedule_clock(winter_utc, "Not/A_Zone"),
            ("2026-12-27".to_string(), 16 * 60 + 15, "CST".to_string())
        );

        // Local mode returns empty abbreviation
        let (_, _, abbr) = resolve_schedule_clock(winter_utc, "local");
        assert_eq!(abbr, "");
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    #[test]
    fn skips_muted_rows_in_arrival_watcher() {
        let today = chrono::NaiveDate::from_ymd_opt(2026, 12, 30);
        let active = AssignmentRow {
            name: "Alex Morgan".into(),
            truck: "770001".into(),
            time: "16:15".into(),
            route: "Route A1".into(),
            ..Default::default()
        };
        assert!(should_alert_row(&active, today));

        let muted = AssignmentRow {
            alert_muted: true,
            ..active
        };
        assert!(!should_alert_row(&muted, today));
    }
}
