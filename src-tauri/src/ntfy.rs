use std::time::Duration;

use yardshift_core::AssignmentRow;

pub const DEFAULT_NTFY_SERVER: &str = "https://ntfy.sh";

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
    let mut body = format!("{} is expected at {}", row.name.trim(), row.time.trim());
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

    use chrono::{Local, Timelike};
    use tauri::Manager;

    use crate::state::AppState;

    tauri::async_runtime::spawn(async move {
        let mut sent: HashSet<(String, usize, String, String)> = HashSet::new();
        let mut current_date = String::new();
        loop {
            tokio::time::sleep(Duration::from_secs(15)).await;
            let now = Local::now();
            let today = now.format("%Y-%m-%d").to_string();
            let now_min = (now.hour() * 60 + now.minute()) as i32;
            let first_tick = today != current_date;
            if first_tick {
                sent.clear();
                current_date = today.clone();
            }

            let (settings, rows) = {
                let state = app_handle.state::<AppState>();
                let Ok(inner) = state.lock_inner() else {
                    continue;
                };
                (
                    inner.data.settings.clone(),
                    inner
                        .data
                        .days
                        .get(&today)
                        .map(|d| d.rows.clone())
                        .unwrap_or_default(),
                )
            };
            if !settings.ntfy_enabled || settings.ntfy_topic.trim().is_empty() {
                // Still skip past rows so enabling mid-day does not spam.
                if first_tick {
                    mark_past(&rows, &settings, now_min, &today, &mut sent);
                }
                continue;
            }

            let lead = settings.ntfy_lead_minutes as i32;
            for (idx, row) in rows.iter().enumerate() {
                if !row.is_active() || row.name.trim().is_empty() {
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
                let body = format_arrival_body(row);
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
fn mark_past(
    rows: &[AssignmentRow],
    settings: &yardshift_core::DispatchSettings,
    now_min: i32,
    today: &str,
    sent: &mut std::collections::HashSet<(String, usize, String, String)>,
) {
    let lead = settings.ntfy_lead_minutes as i32;
    for (idx, row) in rows.iter().enumerate() {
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
}
