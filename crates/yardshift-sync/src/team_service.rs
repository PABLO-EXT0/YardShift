//! Single-process team workspace service. Endpoints are intended for a TLS
//! reverse proxy; the binary only listens on loopback.

pub mod web;

use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, File, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf},
    sync::Arc,
};

use axum::{
    extract::{DefaultBodyLimit, Path as RoutePath, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use chrono::{DateTime, Duration, NaiveDate, Utc};
use rand::{rngs::OsRng, RngCore};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use tokio::sync::Mutex;
use yardshift_core::{remember_driver_names, trim_days, FleetData, SCHEMA_VERSION};

use crate::team::{
    now, sanitize_team_data, Change, Commit, CreateWorkspace, Enrollment, IdentityInput, Invite,
    InviteRequest, JoinWorkspace, Member, Revision, Role, TeamSnapshot, MAX_TEAM_BODY,
    MAX_TEAM_RETENTION,
};

const MAX_MEMBERS: usize = 64;
const MAX_INVITES: usize = 128;

fn random_bytes<const N: usize>() -> [u8; N] {
    let mut bytes = [0; N];
    OsRng.fill_bytes(&mut bytes);
    bytes
}

/// 256-bit device/invite token, never written to server-side storage.
fn token() -> String {
    URL_SAFE_NO_PAD.encode(random_bytes::<32>())
}

pub fn new_mutation_id() -> String {
    random_bytes::<12>()
        .into_iter()
        .fold(String::with_capacity(24), |mut out, byte| {
            use std::fmt::Write as _;
            let _ = write!(out, "{byte:02x}");
            out
        })
}

fn digest(secret: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(secret.as_bytes()))
}

/// Same-directory atomic replacement. Limit file permissions before its first
/// byte is written. On Windows this lives under the current user's app data;
/// on Android the app data directory is private to the application.
pub fn write_private_atomic(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent)?;
    let temp = parent.join(format!(".yardshift-{}.tmp", new_mutation_id()));
    let result = (|| {
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut f = options.open(&temp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        drop(f);
        fs::rename(&temp, path)?;
        if let Ok(dir) = File::open(parent) {
            let _ = dir.sync_all();
        }
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(temp);
    }
    result
}

#[derive(Clone, Deserialize, Serialize)]
struct PendingInvite {
    role: Role,
    expires_at: DateTime<Utc>,
}

#[derive(Clone, Deserialize, Serialize)]
struct AuditEntry {
    #[serde(default)]
    id: String,
    change: Change,
    #[serde(default)]
    mutation_id: String,
    #[serde(default)]
    member_id: String,
}

#[derive(Clone, Deserialize, Serialize)]
struct Workspace {
    snapshot: TeamSnapshot,
    members: BTreeMap<String, Member>, // hashed bearer credential -> public metadata
    invites: BTreeMap<String, PendingInvite>,
    audit: Vec<AuditEntry>,
    #[serde(default)]
    web: web::Accounts,
}

#[derive(Clone)]
pub struct TeamService {
    path: Arc<PathBuf>,
    setup_hash: Option<Arc<String>>,
    workspace: Arc<Mutex<Option<Workspace>>>,
    // Exclusive for the lifetime of every service clone. Multiple processes must
    // not write snapshots against independent in-memory revisions.
    _lock: Arc<File>,
}

impl TeamService {
    pub fn open(
        path: PathBuf,
        setup_secret: Option<&str>,
    ) -> Result<Self, Box<dyn std::error::Error>> {
        let parent = path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        fs::create_dir_all(parent)?;
        let lock = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(path.with_extension("lock"))?;
        lock.try_lock()?;
        let mut workspace: Option<Workspace> = match fs::read(&path) {
            Ok(raw) => Some(serde_json::from_slice(&raw)?),
            Err(err) if err.kind() == io::ErrorKind::NotFound => None,
            Err(err) => return Err(err.into()),
        };
        let audit_ids_changed = if let Some(workspace) = workspace.as_mut() {
            web::migrate_preferences(workspace);
            // Migrate old snapshots before a user's first edit can remove a name.
            // Only the in-memory copy changes until an ordinary workspace save.
            remember_driver_names(&mut workspace.snapshot.data);
            let mut used = BTreeSet::new();
            let mut changed = false;
            for entry in &mut workspace.audit {
                if entry.id.is_empty() || !used.insert(entry.id.clone()) {
                    loop {
                        entry.id = new_mutation_id();
                        if used.insert(entry.id.clone()) {
                            break;
                        }
                    }
                    changed = true;
                }
            }
            changed
        } else {
            false
        };
        if audit_ids_changed {
            let bytes = serde_json::to_vec(workspace.as_ref().expect("loaded workspace"))?;
            write_private_atomic(&path, &bytes)?;
        }
        let setup_secret = setup_secret.filter(|value| {
            value.len() >= 32 && value.len() <= 256 && value.bytes().all(|b| b.is_ascii_graphic())
        });
        if workspace.is_none() && setup_secret.is_none() {
            return Err(io::Error::other(
                "A new workspace requires a random setup secret of at least 32 characters.",
            )
            .into());
        }
        Ok(Self {
            path: Arc::new(path),
            setup_hash: setup_secret.map(|secret| Arc::new(digest(secret))),
            workspace: Arc::new(Mutex::new(workspace)),
            _lock: Arc::new(lock),
        })
    }

    fn save(&self, workspace: &Workspace) -> Result<(), ApiError> {
        let bytes = serde_json::to_vec(workspace).map_err(|_| ApiError::internal())?;
        write_private_atomic(&self.path, &bytes).map_err(|_| ApiError::internal())
    }

    pub fn router(self) -> Router {
        Router::new()
            .route("/healthz", get(|| async { "yardshift-team-v1" }))
            .route("/v1/workspace", post(create))
            .route("/v1/join", post(join))
            .route("/v1/state", get(read_state).put(commit))
            .route("/v1/revision", get(read_revision))
            .route("/v1/audit", get(audit))
            .route("/v1/members", get(members))
            .route("/v1/members/:id", axum::routing::delete(revoke))
            .route("/v1/invites", post(invite))
            .layer(DefaultBodyLimit::max(MAX_TEAM_BODY))
            .with_state(self)
    }
}

struct ApiError(StatusCode);
impl ApiError {
    fn bad() -> Self {
        Self(StatusCode::BAD_REQUEST)
    }
    fn unauthorized() -> Self {
        Self(StatusCode::UNAUTHORIZED)
    }
    fn forbidden() -> Self {
        Self(StatusCode::FORBIDDEN)
    }
    fn missing() -> Self {
        Self(StatusCode::NOT_FOUND)
    }
    fn conflict() -> Self {
        Self(StatusCode::CONFLICT)
    }
    fn internal() -> Self {
        Self(StatusCode::INTERNAL_SERVER_ERROR)
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        // Never reflect request values, personalized data, or sensitive tokens.
        (
            self.0,
            self.0.canonical_reason().unwrap_or("Team request failed"),
        )
            .into_response()
    }
}

fn bearer(headers: &HeaderMap) -> Result<&str, ApiError> {
    headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .filter(|v| !v.is_empty() && v.len() <= 256 && v.bytes().all(|b| b.is_ascii_graphic()))
        .ok_or_else(ApiError::unauthorized)
}

fn authenticate(workspace: &Workspace, headers: &HeaderMap) -> Result<Member, ApiError> {
    workspace
        .members
        .get(&digest(bearer(headers)?))
        .cloned()
        .ok_or_else(ApiError::unauthorized)
}

fn owner(workspace: &Workspace, headers: &HeaderMap) -> Result<Member, ApiError> {
    let member = authenticate(workspace, headers)?;
    if member.role != Role::Owner {
        return Err(ApiError::forbidden());
    }
    Ok(member)
}

fn label(value: &str) -> Result<String, ApiError> {
    let value = value.trim();
    if value.is_empty() || value.chars().count() > 80 || value.chars().any(char::is_control) {
        return Err(ApiError::bad());
    }
    Ok(value.to_string())
}

fn member(identity: IdentityInput, role: Role) -> Result<Member, ApiError> {
    Ok(Member {
        id: new_mutation_id(),
        name: label(&identity.name)?,
        device: label(&identity.device)?,
        role,
        joined_at: now(),
    })
}

fn normalize(data: &mut FleetData) -> Result<(), ApiError> {
    if data.schema_version != SCHEMA_VERSION
        || !(1..=MAX_TEAM_RETENTION).contains(&data.settings.retention_days)
        || data
            .days
            .keys()
            .any(|d| NaiveDate::parse_from_str(d, "%Y-%m-%d").is_err())
    {
        return Err(ApiError::bad());
    }
    sanitize_team_data(data);
    trim_days(data, Utc::now().date_naive());
    Ok(())
}

fn record(workspace: &mut Workspace, member: &Member, summary: String, mutation_id: String) {
    workspace.audit.push(AuditEntry {
        id: new_mutation_id(),
        change: Change {
            revision: workspace.snapshot.revision,
            timestamp: now(),
            name: member.name.clone(),
            device: member.device.clone(),
            summary,
        },
        mutation_id,
        member_id: member.id.clone(),
    });
}

async fn create(
    State(service): State<TeamService>,
    headers: HeaderMap,
    Json(request): Json<CreateWorkspace>,
) -> Result<Json<Enrollment>, ApiError> {
    let provided = digest(bearer(&headers)?);
    let allowed = service
        .setup_hash
        .as_ref()
        .is_some_and(|expected| bool::from(expected.as_bytes().ct_eq(provided.as_bytes())));
    if !allowed {
        return Err(ApiError::unauthorized());
    }
    let mut state = service.workspace.lock().await;
    if state.is_some() {
        return Err(ApiError::conflict());
    }
    let member = member(request.identity, Role::Owner)?;
    let secret = token();
    let mut data = request.initial.unwrap_or_default();
    data.settings.retention_days = request.retention_days;
    normalize(&mut data)?;
    let timestamp = now();
    data.revision = 1;
    data.updated_at = timestamp.clone();
    data.updated_by = member.id.clone();
    let snapshot = TeamSnapshot {
        workspace: label(&request.workspace)?,
        revision: 1,
        updated_at: timestamp,
        data,
    };
    let mut workspace = Workspace {
        snapshot: snapshot.clone(),
        members: BTreeMap::from([(digest(&secret), member.clone())]),
        invites: BTreeMap::new(),
        audit: Vec::new(),
        web: web::Accounts::default(),
    };
    record(
        &mut workspace,
        &member,
        "Workspace created".into(),
        String::new(),
    );
    service.save(&workspace)?;
    *state = Some(workspace);
    Ok(Json(Enrollment {
        member,
        snapshot,
        token: secret,
    }))
}

async fn join(
    State(service): State<TeamService>,
    headers: HeaderMap,
    Json(request): Json<JoinWorkspace>,
) -> Result<Json<Enrollment>, ApiError> {
    let key = digest(bearer(&headers)?);
    let mut state = service.workspace.lock().await;
    let mut next = state.as_ref().ok_or_else(ApiError::missing)?.clone();
    let invite = next
        .invites
        .remove(&key)
        .filter(|invite| invite.expires_at > Utc::now())
        .ok_or_else(ApiError::unauthorized)?;
    if next.members.len() >= MAX_MEMBERS {
        return Err(ApiError::forbidden());
    }
    let member = member(request.identity, invite.role)?;
    let secret = token();
    next.members.insert(digest(&secret), member.clone());
    record(&mut next, &member, "Device joined".into(), String::new());
    service.save(&next)?;
    let snapshot = next.snapshot.clone();
    *state = Some(next);
    Ok(Json(Enrollment {
        member,
        snapshot,
        token: secret,
    }))
}

async fn read_revision(
    State(service): State<TeamService>,
    headers: HeaderMap,
) -> Result<Json<Revision>, ApiError> {
    let state = service.workspace.lock().await;
    let workspace = state.as_ref().ok_or_else(ApiError::missing)?;
    authenticate(workspace, &headers)?;
    Ok(Json(Revision {
        revision: workspace.snapshot.revision,
        updated_at: workspace.snapshot.updated_at.clone(),
    }))
}

async fn read_state(
    State(service): State<TeamService>,
    headers: HeaderMap,
) -> Result<Json<TeamSnapshot>, ApiError> {
    let state = service.workspace.lock().await;
    let workspace = state.as_ref().ok_or_else(ApiError::missing)?;
    authenticate(workspace, &headers)?;
    Ok(Json(workspace.snapshot.clone()))
}

fn diff_size<T: PartialEq>(current: &BTreeMap<String, T>, next: &BTreeMap<String, T>) -> usize {
    current
        .iter()
        .filter(|(k, v)| next.get(*k) != Some(*v))
        .count()
        + next.keys().filter(|k| !current.contains_key(*k)).count()
}

async fn commit(
    State(service): State<TeamService>,
    headers: HeaderMap,
    Json(mut request): Json<Commit>,
) -> Result<Json<TeamSnapshot>, ApiError> {
    let mut state = service.workspace.lock().await;
    let current = state.as_ref().ok_or_else(ApiError::missing)?;
    let member = authenticate(current, &headers)?;
    if !member.role.can_edit() {
        return Err(ApiError::forbidden());
    }
    if request.mutation_id.len() != 24
        || !request
            .mutation_id
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit())
    {
        return Err(ApiError::bad());
    }
    // Safe after an acknowledgment is lost: repeating an already-committed
    // mutation does not create another revision, even if a colleague moved on.
    if current
        .audit
        .iter()
        .rev()
        .any(|entry| entry.member_id == member.id && entry.mutation_id == request.mutation_id)
    {
        return Ok(Json(current.snapshot.clone()));
    }
    if current.snapshot.revision != request.base_revision {
        return Err(ApiError::conflict());
    }
    normalize(&mut request.data)?;
    let old = &current.snapshot.data;
    let changed_rules = request.data.settings != old.settings;
    if changed_rules && member.role != Role::Owner {
        return Err(ApiError::forbidden());
    }
    let changed_days = diff_size(&old.days, &request.data.days);
    let changed_trucks = diff_size(&old.fleet, &request.data.fleet);
    let mut next = current.clone();
    let revision = next
        .snapshot
        .revision
        .checked_add(1)
        .ok_or_else(ApiError::internal)?;
    let timestamp = now();
    request.data.revision = revision;
    request.data.updated_at = timestamp.clone();
    request.data.updated_by = member.id.clone();
    next.snapshot.revision = revision;
    next.snapshot.updated_at = timestamp;
    next.snapshot.data = request.data;
    record(
        &mut next,
        &member,
        format!(
            "{changed_days} schedule day(s), {changed_trucks} truck(s){}",
            if changed_rules {
                ", dispatch rules updated"
            } else {
                ""
            }
        ),
        request.mutation_id,
    );
    service.save(&next)?;
    let snapshot = next.snapshot.clone();
    *state = Some(next);
    Ok(Json(snapshot))
}

async fn audit(
    State(service): State<TeamService>,
    headers: HeaderMap,
) -> Result<Json<Vec<Change>>, ApiError> {
    let state = service.workspace.lock().await;
    let workspace = state.as_ref().ok_or_else(ApiError::missing)?;
    authenticate(workspace, &headers)?;
    Ok(Json(
        workspace
            .audit
            .iter()
            .rev()
            .take(100)
            .map(|entry| entry.change.clone())
            .collect(),
    ))
}

async fn members(
    State(service): State<TeamService>,
    headers: HeaderMap,
) -> Result<Json<Vec<Member>>, ApiError> {
    let state = service.workspace.lock().await;
    let workspace = state.as_ref().ok_or_else(ApiError::missing)?;
    owner(workspace, &headers)?;
    Ok(Json(workspace.members.values().cloned().collect()))
}

async fn invite(
    State(service): State<TeamService>,
    headers: HeaderMap,
    Json(request): Json<InviteRequest>,
) -> Result<Json<Invite>, ApiError> {
    let mut state = service.workspace.lock().await;
    let mut next = state.as_ref().ok_or_else(ApiError::missing)?.clone();
    let actor = owner(&next, &headers)?;
    if !matches!(request.role, Role::Dispatcher | Role::Viewer) {
        return Err(ApiError::forbidden());
    }
    let now = Utc::now();
    next.invites.retain(|_, entry| entry.expires_at > now);
    if next.invites.len() >= MAX_INVITES {
        return Err(ApiError(StatusCode::TOO_MANY_REQUESTS));
    }
    let token = token();
    let expires_at = now + Duration::hours(24);
    next.invites.insert(
        digest(&token),
        PendingInvite {
            role: request.role,
            expires_at,
        },
    );
    record(
        &mut next,
        &actor,
        "Single-use device invite created".into(),
        String::new(),
    );
    service.save(&next)?;
    *state = Some(next);
    Ok(Json(Invite {
        token,
        role: request.role,
        expires_at: expires_at.to_rfc3339(),
    }))
}

async fn revoke(
    State(service): State<TeamService>,
    headers: HeaderMap,
    RoutePath(id): RoutePath<String>,
) -> Result<Json<bool>, ApiError> {
    let mut state = service.workspace.lock().await;
    let mut next = state.as_ref().ok_or_else(ApiError::missing)?.clone();
    let actor = owner(&next, &headers)?;
    let credential = next
        .members
        .iter()
        .find(|(_, member)| member.id == id)
        .map(|(key, member)| (key.clone(), member.clone()))
        .ok_or_else(ApiError::missing)?;
    if credential.1.role == Role::Owner {
        return Err(ApiError::forbidden());
    }
    next.members.remove(&credential.0);
    record(
        &mut next,
        &actor,
        format!("Revoked device: {}", credential.1.device),
        String::new(),
    );
    service.save(&next)?;
    *state = Some(next);
    Ok(Json(true))
}
