//! Web account preferences. Only explicitly personal fields enter this type.
use super::*;
use yardshift_core::DispatchSettings;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct PersonalRules {
    primary_tour_label: String,
    priority_tour_label: String,
    priority_tour_match_regex: String,
    priority_requires_sleeper: bool,
    preferred_priority_tag_or_prefix: String,
    sleeper_reserve_count: usize,
    issue_flag_label: String,
    reuse_hour_pairs: Vec<(u8, u8)>,
    hidden_issue_codes: Vec<String>,
    alert_severity_order: Vec<String>,
    alert_colors: BTreeMap<String, String>,
}

impl PersonalRules {
    pub(super) fn from_settings(settings: &DispatchSettings) -> Self {
        Self {
            primary_tour_label: settings.primary_tour_label.clone(),
            priority_tour_label: settings.priority_tour_label.clone(),
            priority_tour_match_regex: settings.priority_tour_match_regex.clone(),
            priority_requires_sleeper: settings.priority_requires_sleeper,
            preferred_priority_tag_or_prefix: settings.preferred_priority_tag_or_prefix.clone(),
            sleeper_reserve_count: settings.sleeper_reserve_count,
            issue_flag_label: settings.issue_flag_label.clone(),
            reuse_hour_pairs: settings.reuse_hour_pairs.clone(),
            hidden_issue_codes: settings.hidden_issue_codes.clone(),
            alert_severity_order: settings.alert_severity_order.clone(),
            alert_colors: settings.alert_colors.clone(),
        }
    }

    pub(super) fn overlay(&self, settings: &mut DispatchSettings) {
        settings.primary_tour_label = self.primary_tour_label.clone();
        settings.priority_tour_label = self.priority_tour_label.clone();
        settings.priority_tour_match_regex = self.priority_tour_match_regex.clone();
        settings.priority_requires_sleeper = self.priority_requires_sleeper;
        settings.preferred_priority_tag_or_prefix = self.preferred_priority_tag_or_prefix.clone();
        settings.sleeper_reserve_count = self.sleeper_reserve_count;
        settings.issue_flag_label = self.issue_flag_label.clone();
        settings.reuse_hour_pairs = self.reuse_hour_pairs.clone();
        settings.hidden_issue_codes = self.hidden_issue_codes.clone();
        settings.alert_severity_order = self.alert_severity_order.clone();
        settings.alert_colors = self.alert_colors.clone();
    }
}

pub(super) fn for_account(workspace: &Workspace, id: &str) -> PersonalRules {
    workspace
        .web
        .users
        .get(id)
        .and_then(|a| a.preferences.clone())
        .unwrap_or_else(|| PersonalRules::from_settings(&workspace.snapshot.data.settings))
}

pub(super) fn data_for(workspace: &Workspace, id: &str) -> FleetData {
    let mut data = workspace.snapshot.data.clone();
    for_account(workspace, id).overlay(&mut data.settings);
    data
}

pub(super) fn update(workspace: &mut Workspace, id: &str, settings: &DispatchSettings) -> bool {
    let next = PersonalRules::from_settings(settings);
    let account = workspace
        .web
        .users
        .get_mut(id)
        .expect("authenticated account");
    if account.preferences.as_ref() == Some(&next) {
        return false;
    }
    account.preferences = Some(next);
    account.preferences_revision = account.preferences_revision.saturating_add(1);
    true
}

pub(in crate::team_service) fn migrate(workspace: &mut Workspace) {
    let initial = PersonalRules::from_settings(&workspace.snapshot.data.settings);
    for account in workspace.web.users.values_mut() {
        if account.preferences.is_none() {
            account.preferences = Some(initial.clone());
        }
    }
}


#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn legacy_accounts_migrate_without_changing_shared_data_or_credentials() {
        let mut data = FleetData::default();
        data.settings.sleeper_reserve_count = 8;
        data.settings.issue_flag_label = "Legacy fixture".into();
        let mut workspace = Workspace {
            snapshot: TeamSnapshot {
                workspace: "Fixture".into(),
                revision: 14,
                updated_at: now(),
                data,
            },
            members: BTreeMap::new(),
            invites: BTreeMap::new(),
            audit: Vec::new(),
            web: Accounts::default(),
        };
        let actor = member(
            IdentityInput {
                name: "Synthetic Owner".into(),
                device: "Test browser".into(),
            },
            Role::Owner,
        )
        .map_err(|e| e.0)
        .unwrap();
        let id = actor.id.clone();
        let account: Account = serde_json::from_value(json!({
            "member": actor,
            "code_hash": "fixture",
        }))
        .unwrap();
        workspace.web.users.insert(id.clone(), account);
        let cookie = add_session(&mut workspace, &id, "fixture".into());
        let original = workspace.snapshot.data.clone();
        migrate(&mut workspace);
        let mut changed = data_for(&workspace, &id);
        assert_eq!(changed.settings.sleeper_reserve_count, 8);
        changed.settings.sleeper_reserve_count = 3;
        assert!(update(&mut workspace, &id, &changed.settings));
        migrate(&mut workspace);
        assert_eq!(data_for(&workspace, &id).settings.sleeper_reserve_count, 3);
        assert_eq!(workspace.snapshot.data, original);
        assert_eq!(workspace.snapshot.revision, 14);
        assert_eq!(workspace.web.users[&id].code_hash, "fixture");
        assert_eq!(workspace.web.sessions[&digest(&cookie)].member_id, id);
        let saved = serde_json::to_vec(&workspace).unwrap();
        let mut restored: Workspace = serde_json::from_slice(&saved).unwrap();
        migrate(&mut restored);
        assert_eq!(data_for(&restored, &id).settings.sleeper_reserve_count, 3);
        assert_eq!(restored.web.users[&id].preferences_revision, 1);
    }
}
