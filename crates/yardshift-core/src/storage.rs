use crate::model::FleetData;
use crate::CoreError;
use chrono::{Duration, Local, NaiveDate};
use std::fs::{self, File};
use std::io::Write;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

pub const MAX_BACKUPS: usize = 30;

/// Atomically writes `bytes` to `path` using a sibling temp file, fsync, and rename.
pub fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), CoreError> {
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent)?;

    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let pid = std::process::id();
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("data.json");
    let temp_path = parent.join(format!(".{file_name}.{pid}.{nanos}.tmp"));

    let write_res = (|| -> Result<(), CoreError> {
        let mut file = File::create(&temp_path)?;
        file.write_all(bytes)?;
        file.flush()?;
        file.sync_all()?;
        drop(file);
        fs::rename(&temp_path, path)?;
        if let Ok(dir) = File::open(parent) {
            let _ = dir.sync_all();
        }
        Ok(())
    })();

    if write_res.is_err() {
        let _ = fs::remove_file(&temp_path);
    }

    write_res
}

/// Adds names from retained schedules to the persistent driver directory.
pub fn remember_driver_names(data: &mut FleetData) {
    // First spelling wins, with whitespace and Unicode case-insensitive keys.
    let mut names = std::collections::BTreeMap::new();
    let rule_names = data
        .settings
        .driver_rules
        .iter()
        .map(|rule| rule.driver_name.as_str());
    let row_names = data
        .days
        .values()
        .flat_map(|day| day.rows.iter().map(|row| row.name.as_str()));
    for name in data
        .driver_names
        .iter()
        .map(String::as_str)
        .chain(rule_names)
        .chain(row_names)
    {
        let name = name.split_whitespace().collect::<Vec<_>>().join(" ");
        if !name.is_empty() {
            names.entry(name.to_lowercase()).or_insert(name);
        }
    }
    data.driver_names = names.into_values().collect();
}

/// Removes scheduled days strictly older than `today - data.settings.retention_days`.
/// Returns `true` if one or more days were pruned.
pub fn trim_days(data: &mut FleetData, today: NaiveDate) -> bool {
    remember_driver_names(data);
    let cutoff = today - Duration::days(data.settings.retention_days as i64);
    let before = data.days.len();
    data.days.retain(|date_str, _| {
        NaiveDate::parse_from_str(date_str, "%Y-%m-%d")
            .map(|d| d >= cutoff)
            .unwrap_or(true)
    });
    data.days.len() != before
}

fn backups_dir(path: &Path) -> std::path::PathBuf {
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    parent.join("backups")
}

/// Lists rolling backup filenames (`fleet-*.json`) sorted newest-first.
pub fn list_backups(path: &Path) -> Result<Vec<String>, CoreError> {
    let dir = backups_dir(path);
    if !dir.exists() {
        return Ok(Vec::new());
    }

    let mut names = Vec::new();
    for entry in fs::read_dir(&dir)? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with("fleet-") && name.ends_with(".json") && entry.path().is_file() {
            names.push(name);
        }
    }
    names.sort_by(|a, b| b.cmp(a));
    Ok(names)
}

/// Prunes expired days, snapshots the existing file into `backups/`, writes atomically,
/// and keeps at most `MAX_BACKUPS` (30) rolling backups.
pub fn save_with_backup(
    path: &Path,
    data: &mut FleetData,
    today: NaiveDate,
) -> Result<(), CoreError> {
    trim_days(data, today);

    let dir = backups_dir(path);
    if path.exists() {
        fs::create_dir_all(&dir)?;
        let existing_bytes = fs::read(path)?;
        let stamp = Local::now().format("fleet-%Y%m%d-%H%M%S-%6f").to_string();
        let mut backup_path = dir.join(format!("{stamp}.json"));
        let mut counter = 0u32;
        while backup_path.exists() {
            counter += 1;
            backup_path = dir.join(format!("{stamp}-{counter}.json"));
        }
        write_atomic(&backup_path, &existing_bytes)?;
    }

    let raw = serde_json::to_vec_pretty(data)?;
    write_atomic(path, &raw)?;

    let existing = list_backups(path)?;
    for stale_name in existing.into_iter().skip(MAX_BACKUPS) {
        let _ = fs::remove_file(dir.join(stale_name));
    }

    Ok(())
}

/// Loads `FleetData` from `path`.
pub fn load_fleet_data(path: &Path) -> Result<FleetData, CoreError> {
    let raw = fs::read(path)?;
    let data: FleetData = serde_json::from_slice(&raw)?;
    Ok(data)
}

/// Restores a named backup from `backups/` onto `path` atomically and returns its contents.
pub fn restore_backup(path: &Path, name: &str) -> Result<FleetData, CoreError> {
    if name.contains('/')
        || name.contains('\\')
        || !name.starts_with("fleet-")
        || !name.ends_with(".json")
    {
        return Err(CoreError::Validation(format!(
            "Invalid backup name: {name}"
        )));
    }
    let backup_path = backups_dir(path).join(name);
    if !backup_path.is_file() {
        return Err(CoreError::Validation(format!("Backup not found: {name}")));
    }

    let raw = fs::read(&backup_path)?;
    let data: FleetData = serde_json::from_slice(&raw)?;
    write_atomic(path, &raw)?;
    Ok(data)
}
