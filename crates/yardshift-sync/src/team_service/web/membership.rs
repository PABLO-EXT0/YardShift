//! Browser account scopes and the team-facing record projection.
use super::*;

pub(super) fn manager(workspace: &Workspace, headers: &HeaderMap) -> Result<Member, ApiError> {
    let (_, actor) = authenticate_web(workspace, headers)?;
    if !matches!(actor.role, Role::Owner | Role::TeamAdmin) {
        return Err(ApiError::forbidden());
    }
    Ok(actor)
}

pub(super) fn can_view_account(actor: Role, target: Role) -> bool {
    actor == Role::Owner || actor == Role::TeamAdmin && target == Role::Dispatcher
}

pub(super) fn can_manage_account(actor: Role, target: Role) -> bool {
    target != Role::Owner && can_view_account(actor, target)
}

pub(super) fn account_defaults(workspace: &Workspace) -> preferences::PersonalRules {
    let owner = workspace
        .web
        .users
        .values()
        .find(|account| account.member.role == Role::Owner);
    preferences::for_account(
        workspace,
        owner.map_or("", |account| account.member.id.as_str()),
    )
}

fn recovery_actor(workspace: &Workspace, actor_id: &str) -> bool {
    workspace
        .web
        .users
        .get(actor_id)
        .is_some_and(|account| account.member.role == Role::Owner)
        || workspace
            .members
            .values()
            .any(|member| member.id == actor_id && member.role == Role::Owner)
}

pub(super) fn recovery_activity(workspace: &Workspace, entry: &AuditEntry) -> bool {
    if !entry.member_id.is_empty() {
        return recovery_actor(workspace, &entry.member_id);
    }
    // Older audit records predate author IDs. Match only legacy entries by
    // their saved name; never use names for authorization.
    workspace
        .web
        .users
        .values()
        .map(|account| &account.member)
        .chain(workspace.members.values())
        .any(|member| member.role == Role::Owner && member.name == entry.change.name)
}

pub(super) fn board_data(workspace: &Workspace, actor: &Member) -> FleetData {
    let mut data = preferences::data_for(workspace, &actor.id);
    if actor.role != Role::Owner && recovery_actor(workspace, &data.updated_by) {
        data.updated_by.clear();
    }
    data
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn management_scope_is_dispatchers_only_for_team_admins() {
        let roles = [Role::Owner, Role::TeamAdmin, Role::Dispatcher, Role::Viewer];
        for actor in roles {
            for target in roles {
                assert_eq!(
                    can_view_account(actor, target),
                    actor == Role::Owner
                        || (actor == Role::TeamAdmin && target == Role::Dispatcher)
                );
                assert_eq!(
                    can_manage_account(actor, target),
                    actor == Role::Owner && target != Role::Owner
                        || actor == Role::TeamAdmin && target == Role::Dispatcher
                );
            }
        }
        assert!(Role::TeamAdmin.can_edit());
        assert!(!Role::Viewer.can_edit());
    }
}
