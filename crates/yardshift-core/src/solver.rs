use crate::model::{normalize_key, AssignmentRow, DispatchSettings, Truck, TruckStatus};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub enum IssueSeverity {
    Error,
    Warning,
    Info,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RowIssue {
    pub severity: IssueSeverity,
    pub code: String,
    pub message: String,
}

impl RowIssue {
    pub fn error(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            severity: IssueSeverity::Error,
            code: code.into(),
            message: message.into(),
        }
    }

    pub fn warning(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            severity: IssueSeverity::Warning,
            code: code.into(),
            message: message.into(),
        }
    }
}

/// Checks whether a truck is eligible to be assigned to `row`.
/// Returns `None` if eligible, or `Some(RowIssue)` describing the blocking constraint.
pub fn check_truck_eligibility(
    row: &AssignmentRow,
    truck_id: &str,
    fleet: &BTreeMap<String, Truck>,
    settings: &DispatchSettings,
    manual: bool,
) -> Option<RowIssue> {
    let id = truck_id.trim().to_uppercase();
    let Some(truck) = fleet.get(&id) else {
        return Some(RowIssue::error("unknown_truck", "Unknown truck"));
    };

    if truck.status != TruckStatus::Active {
        let msg = if truck.note.trim().is_empty() {
            truck.status.to_string()
        } else {
            format!("{} • {}", truck.status, truck.note.trim())
        };
        return Some(RowIssue::error("truck_unavailable", msg));
    }

    if let Some(rule) = settings.find_driver_rule(&row.name) {
        let is_preferred = rule.normalized_preferred_unit().as_deref() == Some(id.as_str());
        if !is_preferred {
            let prefix_blocked = rule
                .exclude_prefixes
                .iter()
                .filter(|p| !p.trim().is_empty())
                .any(|p| id.starts_with(&p.trim().to_uppercase()));
            if prefix_blocked {
                let msg = match rule.normalized_preferred_unit() {
                    Some(pref) => format!("Needs {pref} or eligible unit"),
                    None => format!("Unit prefix excluded for {}", row.name.trim()),
                };
                return Some(RowIssue::error("rule_excluded_prefix", msg));
            }

            if !rule.allowed_makes.is_empty() {
                let make_ok = rule
                    .allowed_makes
                    .iter()
                    .any(|m| m.trim().eq_ignore_ascii_case(truck.make.trim()));
                if !make_ok {
                    let msg = match rule.normalized_preferred_unit() {
                        Some(pref) => {
                            format!("Needs {pref} or {}", rule.allowed_makes.join(" / "))
                        }
                        None => format!("Allowed makes: {}", rule.allowed_makes.join(" / ")),
                    };
                    return Some(RowIssue::error("rule_disallowed_make", msg));
                }
            }

            if rule.exclude_sleeper_on_primary && !row.priority_tour && truck.is_sleeper {
                return Some(RowIssue::error(
                    "rule_no_sleeper_primary",
                    format!("Sleeper excluded on {} tour", settings.primary_tour_label),
                ));
            }
        }
    }

    if row.priority_tour && settings.priority_requires_sleeper && !truck.is_sleeper && !manual {
        return Some(RowIssue::error("sleeper_required", "Sleeper required"));
    }

    None
}

/// Returns true if two rows' start hours form a configured double-shift reuse pair.
pub fn can_reuse_pair(a: &AssignmentRow, b: &AssignmentRow, settings: &DispatchSettings) -> bool {
    let (Some(ha), Some(hb)) = (a.parsed_hour(), b.parsed_hour()) else {
        return false;
    };
    let pair = (ha.min(hb), ha.max(hb));
    settings
        .reuse_hour_pairs
        .iter()
        .any(|&(x, y)| (x.min(y), x.max(y)) == pair)
}

#[derive(Clone)]
struct FlowEdge {
    to: usize,
    rev: usize,
    cap: i32,
    cost: i64,
}

struct MinCostFlow {
    graph: Vec<Vec<FlowEdge>>,
}

impl MinCostFlow {
    fn new(n: usize) -> Self {
        Self {
            graph: vec![Vec::new(); n],
        }
    }

    fn add_edge(&mut self, from: usize, to: usize, cap: i32, cost: i64) -> (usize, usize) {
        let from_idx = self.graph[from].len();
        let to_idx = self.graph[to].len();
        self.graph[from].push(FlowEdge {
            to,
            rev: to_idx,
            cap,
            cost,
        });
        self.graph[to].push(FlowEdge {
            to: from,
            rev: from_idx,
            cap: 0,
            cost: -cost,
        });
        (from, from_idx)
    }

    fn run(&mut self, source: usize, sink: usize) {
        const INF: i64 = i64::MAX / 4;
        let n = self.graph.len();
        loop {
            let mut dist = vec![INF; n];
            let mut in_queue = vec![false; n];
            let mut prev: Vec<Option<(usize, usize)>> = vec![None; n];
            let mut queue = VecDeque::new();

            dist[source] = 0;
            in_queue[source] = true;
            queue.push_back(source);

            while let Some(u) = queue.pop_front() {
                in_queue[u] = false;
                for (ei, e) in self.graph[u].iter().enumerate() {
                    if e.cap > 0 && dist[u] + e.cost < dist[e.to] {
                        dist[e.to] = dist[u] + e.cost;
                        prev[e.to] = Some((u, ei));
                        if !in_queue[e.to] {
                            in_queue[e.to] = true;
                            queue.push_back(e.to);
                        }
                    }
                }
            }

            if prev[sink].is_none() {
                break;
            }

            let mut v = sink;
            while v != source {
                let (u, ei) = prev[v].expect("path node missing");
                let rev = self.graph[u][ei].rev;
                self.graph[u][ei].cap -= 1;
                self.graph[v][rev].cap += 1;
                v = u;
            }
        }
    }

    fn edge_used(&self, edge_ref: (usize, usize)) -> bool {
        self.graph[edge_ref.0][edge_ref.1].cap == 0
    }
}

#[allow(clippy::too_many_arguments)]
fn solve_pass(
    out: &mut [AssignmentRow],
    candidate_indices: &[usize],
    fleet: &BTreeMap<String, Truck>,
    available: &[String],
    sleeper_slots: usize,
    prior: &HashMap<String, String>,
    keep_for_standard: &HashSet<String>,
    settings: &DispatchSettings,
) {
    if candidate_indices.is_empty() || available.is_empty() {
        return;
    }

    let source = 0usize;
    let sink = 1usize;
    let reserve = 2usize;
    let cand_base = 3usize;
    let truck_base = cand_base + candidate_indices.len();
    let total_nodes = truck_base + available.len();

    let mut mcf = MinCostFlow::new(total_nodes);
    mcf.add_edge(reserve, sink, sleeper_slots as i32, 0);

    for (ti, truck_id) in available.iter().enumerate() {
        let truck = &fleet[truck_id];
        let target = if truck.is_sleeper { reserve } else { sink };
        mcf.add_edge(truck_base + ti, target, 1, 0);
    }

    let mut links: Vec<((usize, usize), usize, String)> = Vec::new();
    let pref_token = settings.preferred_priority_tag_or_prefix.trim();

    for (ci, &row_idx) in candidate_indices.iter().enumerate() {
        let row = &out[row_idx];
        let name_key = normalize_key(&row.name);
        let rule = settings.find_driver_rule(&row.name);

        let driver_priority_cost = match rule {
            Some(r) => -10_000_000i64 - (r.priority_rank.clamp(-1_000, 1_000) as i64) * 100_000,
            None => 0,
        };
        mcf.add_edge(source, cand_base + ci, 1, driver_priority_cost);

        for (ti, truck_id) in available.iter().enumerate() {
            if check_truck_eligibility(row, truck_id, fleet, settings, false).is_some() {
                continue;
            }
            let truck = &fleet[truck_id];
            let mut cost: i64 = 0;

            if truck.flagged {
                cost += 1_000;
            }
            if truck.is_sleeper {
                cost += 10;
            }
            if keep_for_standard.contains(truck_id) {
                cost += 100;
            }

            if !pref_token.is_empty() && truck.matches_tag_or_prefix(pref_token) {
                if row.priority_tour {
                    // Clean preferred beats flagged preferred, which beats continuity on non-preferred.
                    cost += if !truck.flagged { -250_000 } else { -150_000 };
                } else {
                    cost += 25;
                }
            }

            if prior.get(&name_key).map(String::as_str) == Some(truck_id.as_str()) {
                cost -= 100_000;
            }

            if let Some(r) = rule {
                if r.normalized_preferred_unit().as_deref() == Some(truck_id.as_str()) {
                    cost -= 2_000_000 + (r.priority_rank.clamp(-1_000, 1_000) as i64) * 500_000;
                }
            }

            let edge_ref = mcf.add_edge(cand_base + ci, truck_base + ti, 1, cost);
            links.push((edge_ref, row_idx, truck_id.clone()));
        }
    }

    mcf.run(source, sink);

    for (edge_ref, row_idx, truck_id) in links {
        if mcf.edge_used(edge_ref) {
            out[row_idx].truck = truck_id;
        }
    }
}

/// Runs the two-pass exact Min-Cost Max-Flow assignment solver.
///
/// Pass 1 assigns priority tour rows (typically sleepers).
/// Pass 2 assigns standard rows while respecting `sleeper_reserve_count`, day-cab preference,
/// previous-day continuity, and configured `driver_rules`.
///
/// When `fill_gaps` is true, existing non-empty assignments are preserved.
pub fn plan_assignments(
    rows: &[AssignmentRow],
    fleet: &BTreeMap<String, Truck>,
    yesterday_rows: &[AssignmentRow],
    settings: &DispatchSettings,
    fill_gaps: bool,
) -> Vec<AssignmentRow> {
    let mut out = rows.to_vec();

    let todo_indices: Vec<usize> = out
        .iter()
        .enumerate()
        .filter(|(_, r)| {
            !r.name.trim().is_empty() && !r.locked && (!fill_gaps || r.truck.trim().is_empty())
        })
        .map(|(i, _)| i)
        .collect();

    for &idx in &todo_indices {
        out[idx].truck.clear();
    }

    let prior: HashMap<String, String> = yesterday_rows
        .iter()
        .filter(|r| !r.name.trim().is_empty() && !r.truck.trim().is_empty())
        .map(|r| (normalize_key(&r.name), r.truck.trim().to_uppercase()))
        .collect();

    let standard_prior: HashSet<String> = todo_indices
        .iter()
        .filter(|&&i| !out[i].priority_tour)
        .filter_map(|&i| prior.get(&normalize_key(&out[i].name)).cloned())
        .collect();

    for is_priority in [true, false] {
        let used: HashSet<String> = out
            .iter()
            .filter(|r| !r.truck.trim().is_empty())
            .map(|r| r.truck.trim().to_uppercase())
            .collect();

        let available: Vec<String> = fleet
            .iter()
            .filter(|(id, t)| t.status == TruckStatus::Active && !used.contains(*id))
            .map(|(id, _)| id.clone())
            .collect();

        let avail_sleepers = available
            .iter()
            .filter(|id| fleet.get(*id).map(|t| t.is_sleeper).unwrap_or(false))
            .count();

        let sleeper_slots = if is_priority {
            avail_sleepers
        } else {
            avail_sleepers.saturating_sub(settings.sleeper_reserve_count)
        };

        let pass_candidates: Vec<usize> = todo_indices
            .iter()
            .copied()
            .filter(|&i| out[i].priority_tour == is_priority)
            .collect();

        let keep = if is_priority {
            &standard_prior
        } else {
            &HashSet::new()
        };

        solve_pass(
            &mut out,
            &pass_candidates,
            fleet,
            &available,
            sleeper_slots,
            &prior,
            keep,
            settings,
        );
    }

    out
}

/// Validates every row and returns structured issues indexed identically to `rows`.
pub fn validate_issues(
    rows: &[AssignmentRow],
    fleet: &BTreeMap<String, Truck>,
    settings: &DispatchSettings,
) -> Vec<Vec<RowIssue>> {
    let mut used: HashMap<String, Vec<usize>> = HashMap::new();
    for (idx, r) in rows.iter().enumerate() {
        let t = r.truck.trim().to_uppercase();
        if !t.is_empty() {
            used.entry(t).or_default().push(idx);
        }
    }

    let spare_sleepers = fleet
        .iter()
        .filter(|(id, t)| {
            t.is_sleeper && t.status == TruckStatus::Active && !used.contains_key(*id)
        })
        .count();

    let mut result = Vec::with_capacity(rows.len());

    for row in rows {
        let mut flags = Vec::new();
        if !row.is_active() {
            result.push(flags);
            continue;
        }

        let truck_id = row.truck.trim().to_uppercase();

        if !truck_id.is_empty() {
            // Warn if another driver on the sheet has a higher priority_rank for this preferred unit.
            let my_rank = settings
                .find_driver_rule(&row.name)
                .map(|r| r.priority_rank)
                .unwrap_or(i32::MIN);
            let my_key = normalize_key(&row.name);

            for rule in &settings.driver_rules {
                if rule.normalized_preferred_unit().as_deref() != Some(truck_id.as_str()) {
                    continue;
                }
                if rule.priority_rank <= my_rank {
                    continue;
                }
                let rule_key = normalize_key(&rule.driver_name);
                if rule_key == my_key {
                    continue;
                }
                let other_present = rows
                    .iter()
                    .any(|other| normalize_key(&other.name) == rule_key && !other.priority_tour);
                if other_present {
                    flags.push(RowIssue::warning(
                        "preferred_unit_conflict",
                        format!("{} has priority for {truck_id}", rule.driver_name.trim()),
                    ));
                    break;
                }
            }
        }

        if truck_id.is_empty() {
            flags.push(RowIssue::warning("unassigned", "Unassigned"));
            result.push(flags);
            continue;
        }

        if let Some(issue) = check_truck_eligibility(row, &truck_id, fleet, settings, false) {
            if issue.code == "sleeper_required"
                && !row.exception_stamp.is_empty()
                && row.exception_stamp == row.stamp()
            {
                flags.push(RowIssue::warning(
                    "exception_confirmed",
                    format!("{} • day cab confirmed", settings.priority_tour_label),
                ));
            } else {
                flags.push(issue);
            }
        }

        if let Some(indices) = used.get(&truck_id) {
            if indices.len() > 1 {
                let reuse_ok = indices.len() == 2
                    && can_reuse_pair(&rows[indices[0]], &rows[indices[1]], settings);
                if reuse_ok {
                    flags.push(RowIssue::warning(
                        "duplicate_reuse_ok",
                        "Duplicate • verify return",
                    ));
                } else if indices.iter().all(|&i| rows[i].parsed_hour().is_some()) {
                    flags.push(RowIssue::error(
                        "duplicate_outside_window",
                        "Duplicate outside window",
                    ));
                } else {
                    flags.push(RowIssue::error(
                        "duplicate_time_unknown",
                        "Duplicate • time unknown",
                    ));
                }
            }
        }

        if let Some(truck) = fleet.get(&truck_id) {
            if truck.flagged {
                flags.push(RowIssue::warning(
                    "flagged_unit",
                    format!("{} • send reminder", settings.issue_flag_label),
                ));
            }
            if truck.is_sleeper
                && !row.priority_tour
                && spare_sleepers < settings.sleeper_reserve_count
            {
                flags.push(RowIssue::warning(
                    "sleeper_reserve_low",
                    "Check sleeper reserve",
                ));
            }
        }

        result.push(flags);
    }

    result
}

/// Returns sorted IDs of all active trucks not currently assigned to any row.
pub fn free_spares(rows: &[AssignmentRow], fleet: &BTreeMap<String, Truck>) -> Vec<String> {
    let used: HashSet<String> = rows
        .iter()
        .filter(|r| !r.truck.trim().is_empty())
        .map(|r| r.truck.trim().to_uppercase())
        .collect();

    fleet
        .iter()
        .filter(|(id, t)| t.status == TruckStatus::Active && !used.contains(*id))
        .map(|(id, _)| id.clone())
        .collect()
}

/// Ranks eligible replacement truck IDs for the given driver row index.
pub fn spare_choices(
    row_idx: usize,
    rows: &[AssignmentRow],
    fleet: &BTreeMap<String, Truck>,
    settings: &DispatchSettings,
) -> Vec<String> {
    let Some(row) = rows.get(row_idx) else {
        return Vec::new();
    };

    let pref_token = settings.preferred_priority_tag_or_prefix.trim();
    let rule_pref = settings
        .find_driver_rule(&row.name)
        .and_then(|r| r.normalized_preferred_unit());

    let mut eligible: Vec<String> = free_spares(rows, fleet)
        .into_iter()
        .filter(|id| check_truck_eligibility(row, id, fleet, settings, false).is_none())
        .collect();

    eligible.sort_by_key(|id| {
        let t = &fleet[id];
        let is_rule_pref = rule_pref.as_deref() == Some(id.as_str());
        let matches_pref_tag = !pref_token.is_empty() && t.matches_tag_or_prefix(pref_token);

        let tier: i32 = if is_rule_pref {
            0
        } else if row.priority_tour {
            if matches_pref_tag && !t.flagged {
                1
            } else if matches_pref_tag {
                2
            } else if !t.flagged {
                3
            } else {
                4
            }
        } else if !t.flagged && !t.is_sleeper && !matches_pref_tag {
            1
        } else if !t.flagged && !t.is_sleeper {
            2
        } else if !t.flagged && !matches_pref_tag {
            3
        } else if !t.flagged {
            4
        } else if !t.is_sleeper {
            5
        } else {
            6
        };

        (tier, id.clone())
    });

    eligible
}
