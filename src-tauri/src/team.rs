//! Team mode is isolated from fleet.json and the legacy peer-sync protocol.
//! Commit acknowledgment, cached snapshot and queued work are persisted together.

use std::{fs, path::Path};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};
use yardshift_core::{load_fleet_data, FleetData};
use yardshift_sync::{
    team::{
        now, sanitize_team_data, Change, Commit, CreateWorkspace, Enrollment, IdentityInput,
        Invite, JoinWorkspace, Member, Role, TeamClient, TeamSnapshot,
    },
    team_service::{new_mutation_id, write_private_atomic},
};

use crate::state::{AppState, InnerState};

#[derive(Clone, Deserialize, Serialize)]
pub struct Session {
    endpoint: String,
    member: Member,
    token: String,
    snapshot: TeamSnapshot,
    pending: Option<Commit>,
    // A reopening device must pull before edits. Never persist an old online state.
    #[serde(skip)]
    ready: bool,
    #[serde(skip)]
    conflict: bool,
    #[serde(skip)]
    last_synced_at: Option<String>,
    #[serde(skip)]
    last_error: Option<String>,
}

impl Session {
    pub fn load(path: &Path) -> Result<Option<Self>, String> {
        match fs::read(path) {
            Ok(raw) => serde_json::from_slice(&raw)
                .map(Some)
                .map_err(|_| "Could not read the private team workspace cache.".into()),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(_) => Err("Could not read the private team workspace cache.".into()),
        }
    }

    fn from_enrollment(endpoint: String, enrollment: Enrollment) -> Self {
        Self {
            endpoint,
            member: enrollment.member,
            token: enrollment.token,
            snapshot: enrollment.snapshot,
            pending: None,
            ready: true,
            conflict: false,
            last_synced_at: Some(now()),
            last_error: None,
        }
    }

    fn save(&self, path: &Path) -> Result<(), String> {
        let bytes = serde_json::to_vec(self)
            .map_err(|_| "Could not serialize team workspace cache.".to_string())?;
        write_private_atomic(path, &bytes)
            .map_err(|_| "Could not save private team workspace cache.".to_string())
    }

    pub fn data(&self) -> &FleetData {
        self.pending
            .as_ref()
            .map(|pending| &pending.data)
            .unwrap_or(&self.snapshot.data)
    }

    pub fn stage(&mut self, data: &mut FleetData, path: &Path) -> Result<(), String> {
        sanitize_team_data(data);
        let mut next = self.clone();
        next.pending = Some(Commit {
            base_revision: self.snapshot.revision,
            mutation_id: new_mutation_id(),
            data: data.clone(),
        });
        if let Err(error) = next.save(path) {
            *data = self.data().clone();
            return Err(error);
        }
        *self = next;
        Ok(())
    }

    fn client(&self) -> Result<TeamClient, String> {
        TeamClient::new(&self.endpoint).map_err(|err| err.to_string())
    }
}

#[derive(Clone, Serialize)]
pub struct Status {
    endpoint: String,
    workspace: String,
    member: Member,
    revision: u64,
    updated_at: String,
    online: bool,
    pending: bool,
    conflict: bool,
    last_synced_at: Option<String>,
    last_error: Option<String>,
}

impl From<&Session> for Status {
    fn from(session: &Session) -> Self {
        Status {
            endpoint: session.endpoint.clone(),
            workspace: session.snapshot.workspace.clone(),
            member: session.member.clone(),
            revision: session.snapshot.revision,
            updated_at: session.snapshot.updated_at.clone(),
            online: session.ready,
            pending: session.pending.is_some(),
            conflict: session.conflict,
            last_synced_at: session.last_synced_at.clone(),
            last_error: session.last_error.clone(),
        }
    }
}

pub fn require_edit(inner: &InnerState, owner_only: bool) -> Result<(), String> {
    let Some(team) = &inner.team else {
        return Ok(());
    };
    if !team.member.role.can_edit() || (owner_only && team.member.role != Role::Owner) {
        return Err("Your team role does not allow this change.".into());
    }
    if team.conflict {
        return Err(
            "A newer team revision exists. Resolve the saved draft in Team Sync first.".into(),
        );
    }
    if !team.ready {
        return Err(
            "Team data is cached and read-only until the server connection is verified.".into(),
        );
    }
    Ok(())
}

pub fn require_local(inner: &InnerState) -> Result<(), String> {
    if inner.team.is_some() {
        return Err(
            "This action is only available in local mode. Use Team Sync for the shared workspace."
                .into(),
        );
    }
    Ok(())
}

fn install(app: &AppHandle, state: &AppState, session: Session) -> Result<Status, String> {
    let mut inner = state.lock_inner()?;
    require_local(&inner)?;
    session.save(&state.team_path)?;
    inner.data = session.data().clone();
    inner.undo_stack.clear();
    let status = Status::from(&session);
    inner.team = Some(session);
    let _ = app.emit("yardshift:data-changed", ());
    let _ = app.emit("yardshift:team-changed", ());
    Ok(status)
}

#[tauri::command]
pub fn team_status(state: State<'_, AppState>) -> Result<Option<Status>, String> {
    Ok(state.lock_inner()?.team.as_ref().map(Status::from))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateInput {
    server_url: String,
    setup_code: String,
    workspace: String,
    identity: IdentityInput,
    include_local: bool,
    retention_days: u32,
}

#[tauri::command]
pub async fn team_create(
    app: AppHandle,
    state: State<'_, AppState>,
    input: CreateInput,
) -> Result<Status, String> {
    let _gate = state.team_gate.lock().await;
    let initial = {
        let inner = state.lock_inner()?;
        require_local(&inner)?;
        input.include_local.then(|| {
            let mut data = inner.data.clone();
            sanitize_team_data(&mut data);
            data
        })
    };
    let client = TeamClient::new(&input.server_url).map_err(|err| err.to_string())?;
    let enrollment = client
        .create(
            input.setup_code.trim(),
            &CreateWorkspace {
                workspace: input.workspace,
                identity: input.identity,
                initial,
                retention_days: input.retention_days,
            },
        )
        .await
        .map_err(|err| err.to_string())?;
    install(
        &app,
        &state,
        Session::from_enrollment(client.origin().to_string(), enrollment),
    )
}

#[tauri::command]
pub async fn team_join(
    app: AppHandle,
    state: State<'_, AppState>,
    server_url: String,
    invite_code: String,
    identity: IdentityInput,
) -> Result<Status, String> {
    let _gate = state.team_gate.lock().await;
    {
        let inner = state.lock_inner()?;
        require_local(&inner)?;
    }
    let client = TeamClient::new(&server_url).map_err(|err| err.to_string())?;
    let enrollment = client
        .join(invite_code.trim(), &JoinWorkspace { identity })
        .await
        .map_err(|err| err.to_string())?;
    install(
        &app,
        &state,
        Session::from_enrollment(client.origin().to_string(), enrollment),
    )
}

pub async fn synchronize(app: &AppHandle, state: &AppState) -> Result<Option<Status>, String> {
    let _gate = state.team_gate.lock().await;
    let Some(session) = state.lock_inner()?.team.clone() else {
        return Ok(None);
    };
    // Never retry a known conflict as a write. Pulling continues to probe access
    // but does not touch the user's queued draft.
    if session.pending.is_some() && !session.conflict {
        let _ = app.emit("yardshift:team-changed", ());
    }
    let client = session.client()?;
    let result = if let Some(pending) = session.pending.as_ref().filter(|_| !session.conflict) {
        client.commit(&session.token, pending).await.map(Some)
    } else {
        match client.revision(&session.token).await {
            Ok(remote) if remote.revision < session.snapshot.revision => {
                let mut next = session;
                next.ready = false;
                next.last_error = Some("Team server revision went backwards. Verify the server and rejoin after exporting any draft.".into());
                let status = Status::from(&next);
                state.lock_inner()?.team = Some(next);
                let _ = app.emit("yardshift:team-changed", ());
                return Ok(Some(status));
            }
            Ok(remote) if remote.revision > session.snapshot.revision && !session.conflict => {
                client.snapshot(&session.token).await.map(Some)
            }
            Ok(_) => Ok(None),
            Err(err) => Err(err),
        }
    };

    let mut inner = state.lock_inner()?;
    let mut next = session.clone();
    let mut refresh_data = false;
    match result {
        Ok(None) => {
            next.ready = true;
            if !next.conflict {
                next.last_error = None;
            }
            next.last_synced_at = Some(now());
        }
        Ok(Some(snapshot)) => {
            if snapshot.revision < session.snapshot.revision {
                next.ready = false;
                next.last_error = Some("Team server revision went backwards. Verify the server and rejoin after exporting any draft.".into());
            } else if next.conflict {
                next.ready = true;
                next.last_synced_at = Some(now());
            } else {
                next.ready = true;
                next.last_error = None;
                next.last_synced_at = Some(now());
                let advanced = snapshot.revision != session.snapshot.revision;
                let own_commit = session
                    .pending
                    .as_ref()
                    .is_some_and(|p| p.base_revision.checked_add(1) == Some(snapshot.revision));
                refresh_data = advanced || next.pending.is_some();
                next.snapshot = snapshot;
                next.pending = None;
                if refresh_data {
                    next.save(&state.team_path)?;
                    inner.data = next.data().clone();
                    if advanced && !own_commit {
                        inner.undo_stack.clear();
                    }
                }
            }
        }
        Err(err) => {
            next.ready = false;
            next.conflict |= err.status == Some(409) && next.pending.is_some();
            next.last_error = Some(err.to_string());
        }
    }
    let status = Status::from(&next);
    let changed = next.ready != session.ready
        || next.conflict != session.conflict
        || next.last_error != session.last_error
        || refresh_data;
    inner.team = Some(next);
    if refresh_data {
        let _ = app.emit("yardshift:data-changed", ());
    }
    if changed {
        let _ = app.emit("yardshift:team-changed", ());
    }
    Ok(Some(status))
}

pub fn start_sync_loop(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        loop {
            let state = app.state::<AppState>();
            let _ = synchronize(&app, &state).await;
            tokio::select! {
                _ = state.team_notify.notified() => {
                    tokio::time::sleep(std::time::Duration::from_millis(750)).await;
                }
                _ = tokio::time::sleep(std::time::Duration::from_secs(15)) => {}
            }
        }
    });
}

#[tauri::command]
pub async fn team_refresh(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Option<Status>, String> {
    synchronize(&app, &state).await
}

fn active(state: &AppState) -> Result<Session, String> {
    state
        .lock_inner()?
        .team
        .clone()
        .ok_or_else(|| "No team workspace is connected.".into())
}

#[tauri::command]
pub async fn team_members(state: State<'_, AppState>) -> Result<Vec<Member>, String> {
    let session = active(&state)?;
    session
        .client()?
        .members(&session.token)
        .await
        .map_err(|err| err.to_string())
}

#[tauri::command]
pub async fn team_history(state: State<'_, AppState>) -> Result<Vec<Change>, String> {
    let session = active(&state)?;
    session
        .client()?
        .audit(&session.token)
        .await
        .map_err(|err| err.to_string())
}

#[tauri::command]
pub async fn team_invite(state: State<'_, AppState>, role: Role) -> Result<Invite, String> {
    let session = active(&state)?;
    session
        .client()?
        .invite(&session.token, role)
        .await
        .map_err(|err| err.to_string())
}

#[tauri::command]
pub async fn team_revoke(state: State<'_, AppState>, member_id: String) -> Result<bool, String> {
    let session = active(&state)?;
    session
        .client()?
        .revoke(&session.token, &member_id)
        .await
        .map_err(|err| err.to_string())
}

#[tauri::command]
pub fn team_export_draft(state: State<'_, AppState>) -> Result<String, String> {
    let session = active(&state)?;
    let pending = session
        .pending
        .ok_or_else(|| "There is no unsynced draft.".to_string())?;
    serde_json::to_string_pretty(&pending.data).map_err(|_| "Could not export the draft.".into())
}

#[tauri::command]
pub async fn team_use_server(app: AppHandle, state: State<'_, AppState>) -> Result<Status, String> {
    let _gate = state.team_gate.lock().await;
    let mut session = active(&state)?;
    let snapshot = session
        .client()?
        .snapshot(&session.token)
        .await
        .map_err(|err| err.to_string())?;
    if snapshot.revision < session.snapshot.revision {
        return Err("Server revision went backwards. Verify the server and rejoin.".into());
    }
    session.snapshot = snapshot;
    session.pending = None;
    session.conflict = false;
    session.ready = true;
    session.last_error = None;
    session.last_synced_at = Some(now());
    session.save(&state.team_path)?;
    let mut inner = state.lock_inner()?;
    inner.data = session.data().clone();
    inner.undo_stack.clear();
    let status = Status::from(&session);
    inner.team = Some(session);
    let _ = app.emit("yardshift:data-changed", ());
    let _ = app.emit("yardshift:team-changed", ());
    Ok(status)
}

#[tauri::command]
pub async fn team_leave(
    app: AppHandle,
    state: State<'_, AppState>,
    discard_draft: bool,
) -> Result<(), String> {
    let _gate = state.team_gate.lock().await;
    let personal = {
        let mut inner = state.lock_inner()?;
        let team = inner
            .team
            .as_ref()
            .ok_or_else(|| "No team workspace is connected.".to_string())?;
        if team.pending.is_some() && !discard_draft {
            return Err(
                "Export your unsynced draft before leaving, or explicitly discard it.".into(),
            );
        }
        let personal = if state.data_path.exists() {
            load_fleet_data(&state.data_path).map_err(|err| err.to_string())?
        } else {
            FleetData::empty()
        };
        fs::remove_file(&state.team_path)
            .map_err(|_| "Could not clear the local team cache.".to_string())?;
        inner.data = personal.clone();
        inner.undo_stack.clear();
        inner.team = None;
        personal
    };
    state.sync_data_to_server(personal).await;
    let _ = app.emit("yardshift:data-changed", ());
    let _ = app.emit("yardshift:team-changed", ());
    Ok(())
}
