use super::*;
use axum::body::Body;
use axum::http::{header::HeaderName, HeaderValue};

mod dispatch;
mod notifications;
mod preferences;

pub(super) use preferences::migrate as migrate_preferences;

const COOKIE: &str = "__Host-yardshift";
const SESSION_HOURS: i64 = 12;
#[derive(Clone, Default, Serialize, Deserialize)]
pub(super) struct Accounts {
    users: BTreeMap<String, Account>,
    sessions: BTreeMap<String, Session>,
    #[serde(default)]
    undo: Option<UndoPoint>,
}

#[derive(Clone, Serialize, Deserialize)]
struct UndoPoint {
    member_id: String,
    revision: u64,
    data: FleetData,
}

#[derive(Clone, Serialize, Deserialize)]
struct Account {
    member: Member,
    code_hash: String,
    #[serde(default)]
    notifications: notifications::PrivateAlerts,
    #[serde(default)]
    preferences: Option<preferences::PersonalRules>,
    #[serde(default)]
    preferences_revision: u64,
}

#[derive(Clone, Serialize, Deserialize)]
struct Session {
    member_id: String,
    device: String,
    expires_at: DateTime<Utc>,
}

#[derive(Clone)]
struct WebState {
    service: TeamService,
    dist: Arc<PathBuf>,
    origin: Arc<String>,
    throttle: Arc<Mutex<Throttle>>,
    notifications: notifications::NotificationService,
}

struct Throttle {
    start: std::time::Instant,
    requests: usize,
}

pub fn router(service: TeamService, dist: PathBuf, origin: String) -> io::Result<Router> {
    let url = reqwest::Url::parse(&origin).map_err(io::Error::other)?;
    if url.scheme() != "https"
        || url.host_str().is_none()
        || url.origin().ascii_serialization() != origin
    {
        return Err(io::Error::other(
            "Set YARDSHIFT_WEB_ORIGIN to an HTTPS origin without a trailing slash.",
        ));
    }
    if !dist.join("index.html").is_file() {
        return Err(io::Error::other("YARDSHIFT_WEB_DIST has no index.html."));
    }
    let notifications = notifications::NotificationService::from_env()?;
    notifications.spawn(service.clone());
    let state = WebState {
        service,
        notifications,
        dist: Arc::new(dist),
        origin: Arc::new(origin),
        throttle: Arc::new(Mutex::new(Throttle {
            start: std::time::Instant::now(),
            requests: 0,
        })),
    };
    Ok(Router::new()
        .route("/healthz", get(|| async { "yardshift-team-web-v1" }))
        .route("/", get(index))
        .route("/assets/:name", get(asset))
        .route("/web/session", get(session_status))
        .route("/web/login", post(login))
        .route("/web/enroll", post(enroll))
        .route("/web/recover", post(recover))
        .route("/web/logout", post(logout))
        .route("/web/admin", get(admin).post(add_account))
        .route("/web/admin/:id", axum::routing::delete(revoke_account))
        .route("/web/admin/:id/rotate", post(rotate_account))
        .route("/web/audit", get(web_audit).delete(clear_web_audit))
        .merge(dispatch::routes())
        .merge(notifications::routes())
        .layer(DefaultBodyLimit::max(MAX_TEAM_BODY))
        .layer(axum::middleware::from_fn(browser_headers))
        .with_state(state))
}

async fn browser_headers(req: axum::extract::Request, next: axum::middleware::Next) -> Response {
    let mut res = next.run(req).await;
    for (name, value) in [
        ("cache-control", "no-store"),
        ("referrer-policy", "same-origin"),
        ("x-content-type-options", "nosniff"),
        ("content-security-policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"),
    ] {
        res.headers_mut().insert(HeaderName::from_static(name), HeaderValue::from_static(value));
    }
    res
}

async fn file(path: PathBuf, mime: &'static str) -> Result<Response, ApiError> {
    let bytes = tokio::fs::read(path)
        .await
        .map_err(|_| ApiError::missing())?;
    let mut res = Response::new(Body::from(bytes));
    res.headers_mut()
        .insert(header::CONTENT_TYPE, HeaderValue::from_static(mime));
    Ok(res)
}

async fn index(State(state): State<WebState>) -> Result<Response, ApiError> {
    file(state.dist.join("index.html"), "text/html; charset=utf-8").await
}

async fn asset(
    State(state): State<WebState>,
    RoutePath(name): RoutePath<String>,
) -> Result<Response, ApiError> {
    if name.starts_with('.')
        || !name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
    {
        return Err(ApiError::missing());
    }
    let mime = match name.rsplit_once('.').map(|(_, ext)| ext) {
        Some("js") => "text/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("woff2") => "font/woff2",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        _ => return Err(ApiError::missing()),
    };
    file(state.dist.join("assets").join(name), mime).await
}

fn same_origin(state: &WebState, headers: &HeaderMap) -> Result<(), ApiError> {
    if headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()) != Some(state.origin.as_str())
        || headers
            .get("sec-fetch-site")
            .is_some_and(|v| v != "same-origin")
    {
        return Err(ApiError::forbidden());
    }
    Ok(())
}

fn session_key(headers: &HeaderMap) -> Result<String, ApiError> {
    headers
        .get(header::COOKIE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| {
            value.split(';').find_map(|part| {
                let (name, value) = part.trim().split_once('=')?;
                (name == COOKIE
                    && value.len() == 43
                    && value
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b)))
                .then(|| digest(value))
            })
        })
        .ok_or_else(ApiError::unauthorized)
}

fn authenticate_web(
    workspace: &Workspace,
    headers: &HeaderMap,
) -> Result<(String, Member), ApiError> {
    let session = workspace
        .web
        .sessions
        .get(&session_key(headers)?)
        .filter(|s| s.expires_at > Utc::now())
        .ok_or_else(ApiError::unauthorized)?;
    let mut actor = workspace
        .web
        .users
        .get(&session.member_id)
        .ok_or_else(ApiError::unauthorized)?
        .member
        .clone();
    actor.device.clone_from(&session.device);
    Ok((session.member_id.clone(), actor))
}

fn owner_web(workspace: &Workspace, headers: &HeaderMap) -> Result<Member, ApiError> {
    let (_, actor) = authenticate_web(workspace, headers)?;
    if actor.role != Role::Owner {
        return Err(ApiError::forbidden());
    }
    Ok(actor)
}

#[derive(Serialize)]
struct BrowserStatus {
    ready: bool,
    workspace: Option<String>,
    revision: Option<u64>,
    preferences_revision: Option<u64>,
    member: Option<Member>,
}

fn status(workspace: Option<&Workspace>, actor: Option<(String, Member)>) -> BrowserStatus {
    let preferences_revision = actor
        .as_ref()
        .and_then(|(id, _)| workspace?.web.users.get(id).map(|a| a.preferences_revision));
    let member = actor.map(|(_, m)| m);
    let ready = workspace.is_some_and(|w| !w.web.users.is_empty());
    let visible = workspace.filter(|_| member.is_some());
    BrowserStatus {
        ready,
        workspace: visible.map(|w| w.snapshot.workspace.clone()),
        revision: visible.map(|w| w.snapshot.revision),
        preferences_revision,
        member,
    }
}

async fn session_status(State(state): State<WebState>, headers: HeaderMap) -> Json<BrowserStatus> {
    let store = state.service.workspace.lock().await;
    Json(status(
        store.as_ref(),
        store
            .as_ref()
            .and_then(|w| authenticate_web(w, &headers).ok()),
    ))
}

fn set_cookie(mut response: Response, secret: &str, max_age: i64) -> Response {
    let cookie =
        format!("{COOKIE}={secret}; Path=/; Max-Age={max_age}; HttpOnly; Secure; SameSite=Strict");
    if let Ok(value) = HeaderValue::from_str(&cookie) {
        response.headers_mut().insert(header::SET_COOKIE, value);
    }
    response
}

fn add_session(workspace: &mut Workspace, member_id: &str, device: String) -> String {
    let now = Utc::now();
    workspace.web.sessions.retain(|_, s| s.expires_at > now);
    let mut existing = workspace
        .web
        .sessions
        .iter()
        .filter(|(_, s)| s.member_id == member_id)
        .map(|(key, s)| (s.expires_at, key.clone()))
        .collect::<Vec<_>>();
    existing.sort_unstable();
    for (_, key) in existing.iter().take(existing.len().saturating_sub(7)) {
        workspace.web.sessions.remove(key);
    }
    let secret = token();
    workspace.web.sessions.insert(
        digest(&secret),
        Session {
            member_id: member_id.to_owned(),
            device,
            expires_at: now + Duration::hours(SESSION_HOURS),
        },
    );
    secret
}

async fn limit(state: &WebState) -> Result<(), ApiError> {
    let mut throttle = state.throttle.lock().await;
    if throttle.start.elapsed().as_secs() >= 60 {
        throttle.start = std::time::Instant::now();
        throttle.requests = 0;
    }
    if throttle.requests >= 40 {
        return Err(ApiError(StatusCode::TOO_MANY_REQUESTS));
    }
    throttle.requests += 1;
    Ok(())
}

#[derive(Deserialize)]
struct Login {
    code: String,
    device: String,
}

async fn login(
    State(state): State<WebState>,
    headers: HeaderMap,
    Json(request): Json<Login>,
) -> Result<Response, ApiError> {
    same_origin(&state, &headers)?;
    limit(&state).await?;
    let code = request.code.trim();
    if code.len() != 43
        || !code
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
    {
        return Err(ApiError::unauthorized());
    }
    let key = digest(code);
    let device = label(&request.device)?;
    let mut store = state.service.workspace.lock().await;
    let mut next = store.as_ref().ok_or_else(ApiError::unauthorized)?.clone();
    let mut found = None;
    for (id, account) in &next.web.users {
        if bool::from(account.code_hash.as_bytes().ct_eq(key.as_bytes())) {
            found = Some(id.clone());
        }
    }
    let id = found.ok_or_else(ApiError::unauthorized)?;
    let cookie = add_session(&mut next, &id, device);
    publish_session(&state, &mut store, next, &cookie, None)
}

fn verify_setup(state: &WebState, code: &str) -> Result<(), ApiError> {
    if code.len() > 256 {
        return Err(ApiError::unauthorized());
    }
    let provided = digest(code.trim());
    if !state
        .service
        .setup_hash
        .as_ref()
        .is_some_and(|expected| bool::from(expected.as_bytes().ct_eq(provided.as_bytes())))
    {
        return Err(ApiError::unauthorized());
    }
    Ok(())
}

#[derive(Deserialize)]
struct Enroll {
    code: String,
    name: String,
    workspace: String,
    device: String,
}

async fn enroll(
    State(state): State<WebState>,
    headers: HeaderMap,
    Json(request): Json<Enroll>,
) -> Result<Response, ApiError> {
    same_origin(&state, &headers)?;
    limit(&state).await?;
    verify_setup(&state, &request.code)?;
    let device = label(&request.device)?;
    let mut store = state.service.workspace.lock().await;
    let mut next = match store.as_ref() {
        Some(w) if !w.web.users.is_empty() => return Err(ApiError::conflict()),
        Some(w) => w.clone(),
        None => {
            let timestamp = now();
            let mut data = FleetData::default();
            data.settings.retention_days = crate::team::DEFAULT_TEAM_RETENTION;
            data.revision = 1;
            data.updated_at.clone_from(&timestamp);
            normalize(&mut data)?;
            Workspace {
                snapshot: TeamSnapshot {
                    workspace: label(&request.workspace)?,
                    revision: 1,
                    updated_at: timestamp,
                    data,
                },
                members: BTreeMap::new(),
                invites: BTreeMap::new(),
                audit: Vec::new(),
                web: Accounts::default(),
            }
        }
    };
    let mut actor = member(
        IdentityInput {
            name: request.name,
            device: device.clone(),
        },
        Role::Owner,
    )?;
    let id = actor.id.clone();
    let code = token();
    actor.device = "Browser".into();
    let preferences = preferences::PersonalRules::from_settings(&next.snapshot.data.settings);
    next.web.users.insert(
        id.clone(),
        Account {
            member: actor.clone(),
            code_hash: digest(&code),
            notifications: Default::default(),
            preferences: Some(preferences),
            preferences_revision: 0,
        },
    );
    actor.device.clone_from(&device);
    record(
        &mut next,
        &actor,
        "Browser owner created".into(),
        String::new(),
    );
    let cookie = add_session(&mut next, &id, device);
    publish_session(&state, &mut store, next, &cookie, Some(code))
}

async fn recover(
    State(state): State<WebState>,
    headers: HeaderMap,
    Json(request): Json<Login>,
) -> Result<Response, ApiError> {
    same_origin(&state, &headers)?;
    limit(&state).await?;
    verify_setup(&state, &request.code)?;
    let device = label(&request.device)?;
    let mut store = state.service.workspace.lock().await;
    let mut next = store.as_ref().ok_or_else(ApiError::unauthorized)?.clone();
    let owner = next
        .web
        .users
        .values_mut()
        .find(|a| a.member.role == Role::Owner)
        .ok_or_else(ApiError::unauthorized)?;
    let mut actor = owner.member.clone();
    actor.device.clone_from(&device);
    let code = token();
    owner.code_hash = digest(&code);
    next.web.sessions.retain(|_, s| s.member_id != actor.id);
    record(
        &mut next,
        &actor,
        "Owner access code recovered; prior sessions revoked".into(),
        String::new(),
    );
    let cookie = add_session(&mut next, &actor.id, device);
    publish_session(&state, &mut store, next, &cookie, Some(code))
}

#[derive(Serialize)]
struct OwnerCode {
    status: BrowserStatus,
    code: String,
}

fn publish_session(
    state: &WebState,
    store: &mut Option<Workspace>,
    next: Workspace,
    cookie: &str,
    code: Option<String>,
) -> Result<Response, ApiError> {
    let session = next
        .web
        .sessions
        .get(&digest(cookie))
        .ok_or_else(ApiError::internal)?;
    let mut actor = next
        .web
        .users
        .get(&session.member_id)
        .ok_or_else(ApiError::internal)?
        .member
        .clone();
    actor.device.clone_from(&session.device);
    let status = status(Some(&next), Some((session.member_id.clone(), actor)));
    state.service.save(&next)?;
    *store = Some(next);
    let res = match code {
        Some(code) => Json(OwnerCode { status, code }).into_response(),
        None => Json(status).into_response(),
    };
    Ok(set_cookie(res, cookie, SESSION_HOURS * 3600))
}

async fn logout(State(state): State<WebState>, headers: HeaderMap) -> Result<Response, ApiError> {
    same_origin(&state, &headers)?;
    let mut store = state.service.workspace.lock().await;
    if let (Ok(key), Some(mut next)) = (session_key(&headers), store.clone()) {
        if next.web.sessions.remove(&key).is_some() {
            state.service.save(&next)?;
            *store = Some(next);
        }
    }
    Ok(set_cookie(StatusCode::NO_CONTENT.into_response(), "", 0))
}

async fn admin(
    State(state): State<WebState>,
    headers: HeaderMap,
) -> Result<Json<Vec<Member>>, ApiError> {
    let store = state.service.workspace.lock().await;
    let workspace = store.as_ref().ok_or_else(ApiError::unauthorized)?;
    owner_web(workspace, &headers)?;
    Ok(Json(
        workspace
            .web
            .users
            .values()
            .map(|a| a.member.clone())
            .collect(),
    ))
}

#[derive(Deserialize)]
struct NewAccount {
    name: String,
    role: Role,
}

#[derive(Serialize)]
struct AccountCode {
    code: String,
    member: Member,
}

async fn add_account(
    State(state): State<WebState>,
    headers: HeaderMap,
    Json(request): Json<NewAccount>,
) -> Result<Json<AccountCode>, ApiError> {
    same_origin(&state, &headers)?;
    let mut store = state.service.workspace.lock().await;
    let mut next = store.as_ref().ok_or_else(ApiError::unauthorized)?.clone();
    let actor = owner_web(&next, &headers)?;
    if request.role == Role::Owner || next.web.users.len() >= MAX_MEMBERS {
        return Err(ApiError::forbidden());
    }
    let member = member(
        IdentityInput {
            name: request.name,
            device: "Browser".into(),
        },
        request.role,
    )?;
    if next
        .web
        .users
        .values()
        .any(|a| a.member.name.eq_ignore_ascii_case(&member.name))
    {
        return Err(ApiError::conflict());
    }
    let code = token();
    let preferences = preferences::for_account(&next, &actor.id);
    next.web.users.insert(
        member.id.clone(),
        Account {
            member: member.clone(),
            code_hash: digest(&code),
            notifications: Default::default(),
            preferences: Some(preferences),
            preferences_revision: 0,
        },
    );
    record(
        &mut next,
        &actor,
        format!("Browser account added: {}", member.name),
        String::new(),
    );
    state.service.save(&next)?;
    *store = Some(next);
    Ok(Json(AccountCode { code, member }))
}

async fn rotate_account(
    State(state): State<WebState>,
    headers: HeaderMap,
    RoutePath(id): RoutePath<String>,
) -> Result<Json<AccountCode>, ApiError> {
    same_origin(&state, &headers)?;
    let mut store = state.service.workspace.lock().await;
    let mut next = store.as_ref().ok_or_else(ApiError::unauthorized)?.clone();
    let actor = owner_web(&next, &headers)?;
    let account = next
        .web
        .users
        .get_mut(&id)
        .filter(|a| a.member.role != Role::Owner)
        .ok_or_else(ApiError::missing)?;
    let code = token();
    account.code_hash = digest(&code);
    let member = account.member.clone();
    next.web.sessions.retain(|_, s| s.member_id != id);
    record(
        &mut next,
        &actor,
        format!("Access code rotated for {}", member.name),
        String::new(),
    );
    state.service.save(&next)?;
    *store = Some(next);
    Ok(Json(AccountCode { code, member }))
}

async fn revoke_account(
    State(state): State<WebState>,
    headers: HeaderMap,
    RoutePath(id): RoutePath<String>,
) -> Result<StatusCode, ApiError> {
    same_origin(&state, &headers)?;
    let mut store = state.service.workspace.lock().await;
    let mut next = store.as_ref().ok_or_else(ApiError::unauthorized)?.clone();
    let actor = owner_web(&next, &headers)?;
    let account = next.web.users.get(&id).ok_or_else(ApiError::missing)?;
    if account.member.role == Role::Owner {
        return Err(ApiError::forbidden());
    }
    let name = account.member.name.clone();
    next.web.users.remove(&id);
    next.web.sessions.retain(|_, s| s.member_id != id);
    record(
        &mut next,
        &actor,
        format!("Browser account revoked: {name}"),
        String::new(),
    );
    state.service.save(&next)?;
    *store = Some(next);
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Serialize)]
struct WebAuditEntry {
    id: String,
    #[serde(flatten)]
    change: Change,
}

#[derive(Deserialize)]
struct DeleteAuditEntries {
    ids: Vec<String>,
}

async fn web_audit(
    State(state): State<WebState>,
    headers: HeaderMap,
) -> Result<Json<Vec<WebAuditEntry>>, ApiError> {
    let store = state.service.workspace.lock().await;
    let workspace = store.as_ref().ok_or_else(ApiError::unauthorized)?;
    authenticate_web(workspace, &headers)?;
    Ok(Json(
        workspace
            .audit
            .iter()
            .rev()
            .take(100)
            .map(|entry| WebAuditEntry {
                id: entry.id.clone(),
                change: entry.change.clone(),
            })
            .collect(),
    ))
}

async fn clear_web_audit(
    State(state): State<WebState>,
    headers: HeaderMap,
    Json(request): Json<DeleteAuditEntries>,
) -> Result<StatusCode, ApiError> {
    same_origin(&state, &headers)?;
    let mut store = state.service.workspace.lock().await;
    let mut next = store.as_ref().ok_or_else(ApiError::unauthorized)?.clone();
    owner_web(&next, &headers)?;
    if request.ids.is_empty()
        || request.ids.len() > 100
        || request.ids.iter().any(|id| id.is_empty() || id.len() > 128)
    {
        return Err(ApiError::bad());
    }
    let selected: BTreeSet<String> = request.ids.iter().cloned().collect();
    if selected.len() != request.ids.len() {
        return Err(ApiError::bad());
    }
    if selected
        .iter()
        .any(|id| !next.audit.iter().any(|entry| entry.id == *id))
    {
        return Err(ApiError::conflict());
    }
    next.audit.retain(|entry| !selected.contains(&entry.id));
    state.service.save(&next)?;
    *store = Some(next);
    Ok(StatusCode::NO_CONTENT)
}
