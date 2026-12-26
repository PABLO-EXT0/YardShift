use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};
use yardshift_core::model::FleetData;

/// Summary of changes applied when merging remote `FleetData` into local `FleetData`.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct MergeSummary {
    pub changed: bool,
    pub trucks_added: usize,
    pub trucks_updated: usize,
    pub days_added: usize,
    pub days_updated: usize,
    pub settings_updated: bool,
    pub new_revision: u64,
}

fn json_eq<T: Serialize>(a: &T, b: &T) -> bool {
    match (serde_json::to_value(a), serde_json::to_value(b)) {
        (Ok(va), Ok(vb)) => va == vb,
        _ => false,
    }
}

fn json_canonical_string<T: Serialize>(v: &T) -> String {
    serde_json::to_string(v).unwrap_or_default()
}

/// Deterministically decide whether `remote` wins a tie against `local`.
fn remote_wins_tie<T: Serialize>(
    local_ts: &str,
    local_by: &str,
    local_val: &T,
    remote_ts: &str,
    remote_by: &str,
    remote_val: &T,
) -> bool {
    match remote_ts.cmp(local_ts) {
        std::cmp::Ordering::Greater => true,
        std::cmp::Ordering::Less => false,
        std::cmp::Ordering::Equal => match remote_by.cmp(local_by) {
            std::cmp::Ordering::Greater => true,
            std::cmp::Ordering::Less => false,
            std::cmp::Ordering::Equal => {
                json_canonical_string(remote_val) > json_canonical_string(local_val)
            }
        },
    }
}

/// Conflict-safe deterministic merge of two `FleetData` snapshots.
///
/// Rules:
/// - Per-truck merge by higher `updated_rev` (tie-break deterministically by timestamp, `updated_by`, canonical JSON).
/// - Per-day schedule merge by higher `updated_rev` (tie-break deterministically by `updated_at`, `updated_by`, canonical JSON).
/// - `settings` merged by overall higher `revision` when changed (tie-break deterministically).
/// - `issues_updated_at` keeps the lexicographically later non-empty timestamp.
/// - Resulting `revision` is `local.revision.max(remote.revision).saturating_add(1)` whenever any change occurs.
pub fn merge_fleet_data(local: &FleetData, remote: &FleetData) -> (FleetData, MergeSummary) {
    let mut merged = local.clone();
    let mut summary = MergeSummary::default();

    // 1. Merge fleet trucks
    let truck_ids: BTreeSet<String> = local
        .fleet
        .keys()
        .chain(remote.fleet.keys())
        .cloned()
        .collect();

    for id in truck_ids {
        match (local.fleet.get(&id), remote.fleet.get(&id)) {
            (None, Some(r_truck)) => {
                merged.fleet.insert(id, r_truck.clone());
                summary.trucks_added += 1;
            }
            (Some(_), None) => {
                // Keep local truck
            }
            (Some(l_truck), Some(r_truck)) => {
                if json_eq(l_truck, r_truck) {
                    continue;
                }
                let take_remote = if r_truck.updated_rev != l_truck.updated_rev {
                    r_truck.updated_rev > l_truck.updated_rev
                } else {
                    remote_wins_tie(
                        &local.updated_at,
                        &local.updated_by,
                        l_truck,
                        &remote.updated_at,
                        &remote.updated_by,
                        r_truck,
                    )
                };
                if take_remote {
                    merged.fleet.insert(id, r_truck.clone());
                    summary.trucks_updated += 1;
                }
            }
            (None, None) => {}
        }
    }

    // 2. Merge day schedules
    let day_keys: BTreeSet<String> = local
        .days
        .keys()
        .chain(remote.days.keys())
        .cloned()
        .collect();

    for date in day_keys {
        match (local.days.get(&date), remote.days.get(&date)) {
            (None, Some(r_day)) => {
                merged.days.insert(date, r_day.clone());
                summary.days_added += 1;
            }
            (Some(_), None) => {
                // Keep local day schedule
            }
            (Some(l_day), Some(r_day)) => {
                if json_eq(l_day, r_day) {
                    continue;
                }
                let take_remote = if r_day.updated_rev != l_day.updated_rev {
                    r_day.updated_rev > l_day.updated_rev
                } else {
                    remote_wins_tie(
                        &l_day.updated_at,
                        &local.updated_by,
                        l_day,
                        &r_day.updated_at,
                        &remote.updated_by,
                        r_day,
                    )
                };
                if take_remote {
                    merged.days.insert(date, r_day.clone());
                    summary.days_updated += 1;
                }
            }
            (None, None) => {}
        }
    }

    // 3. Merge settings by overall higher revision when changed
    if !json_eq(&local.settings, &remote.settings) {
        let take_remote = if remote.revision != local.revision {
            remote.revision > local.revision
        } else {
            remote_wins_tie(
                &local.updated_at,
                &local.updated_by,
                &local.settings,
                &remote.updated_at,
                &remote.updated_by,
                &remote.settings,
            )
        };
        if take_remote {
            merged.settings = remote.settings.clone();
            summary.settings_updated = true;
        }
    }

    // 4. Merge issues_updated_at
    let mut meta_changed = false;
    if !remote.issues_updated_at.is_empty() && remote.issues_updated_at > merged.issues_updated_at {
        merged.issues_updated_at = remote.issues_updated_at.clone();
        meta_changed = true;
    }

    // 5. Schema version (take highest known)
    if remote.schema_version > merged.schema_version {
        merged.schema_version = remote.schema_version;
        meta_changed = true;
    }

    let any_changed = summary.trucks_added > 0
        || summary.trucks_updated > 0
        || summary.days_added > 0
        || summary.days_updated > 0
        || summary.settings_updated
        || meta_changed;

    if any_changed {
        summary.changed = true;
        merged.revision = local.revision.max(remote.revision).saturating_add(1);
        let now = chrono::Utc::now().to_rfc3339();
        if remote.updated_at > merged.updated_at {
            merged.updated_at = remote.updated_at.clone();
        } else if merged.updated_at.is_empty() {
            merged.updated_at = now;
        }
        summary.new_revision = merged.revision;
    } else {
        summary.changed = false;
        summary.new_revision = merged.revision;
    }

    (merged, summary)
}
