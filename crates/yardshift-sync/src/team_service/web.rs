use super::*;
use argon2::{
    password_hash::{PasswordHash, PasswordHasher, PasswordVerifier, SaltString},
    Argon2,
};
use axum::body::Body;
use axum::http::{header::HeaderName, HeaderValue};

mod dispatch;
mod membership;
mod notifications;
mod preferences;

pub(super) use preferences::migrate as migrate_preferences;

const COOKIE: &str = "__Host-yardshift";
const RESET_COOKIE: &str = "__Host-yardshift-reset";
const SESSION_HOURS: i64 = 12;
const RESET_MINUTES: i64 = 10;
const PASSWORD_MIN: usize = 6;
const PASSWORD_MAX: usize = 256;
const AUTH_WINDOW_SECS: u64 = 15 * 60;
const AUTH_ATTEMPTS_PER_IP: u8 = 8;
const AUTH_ATTEMPTS_GLOBAL: u8 = 32;
const RECOVERY_ATTEMPTS_GLOBAL: u8 = 24;
const RESET_ATTEMPTS_GLOBAL: u8 = 24;
const SETUP_ATTEMPTS_GLOBAL: u8 = 16;
#[derive(Clone, Default, Serialize, Deserialize)]
pub(super) struct Accounts {
    users: BTreeMap<String, Account>,
    sessions: BTreeMap<String, Session>,
    #[serde(default)]
    undo: Option<UndoPoint>,
    #[serde(default)]
    password_index_salt: Option<String>,
    #[serde(default)]
    password_challenges: BTreeMap<String, PasswordChallenge>,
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
    #[serde(default)]
    password_hash: Option<String>,
    #[serde(default)]
    password_lookup: Option<String>,
    #[serde(default = "default_true")]
    recovery_enabled: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Clone, Serialize, Deserialize)]
struct PasswordChallenge {
    member_id: String,
    device: String,
    expires_at: DateTime<Utc>,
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
    kdf: Arc<tokio::sync::Semaphore>,
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum AuthBucket {
    Password,
    Recovery,
    Reset,
    Setup,
}

impl AuthBucket {
    fn global_limit(self) -> u8 {
        match self {
            Self::Password => AUTH_ATTEMPTS_GLOBAL,
            Self::Recovery => RECOVERY_ATTEMPTS_GLOBAL,
            Self::Reset => RESET_ATTEMPTS_GLOBAL,
            Self::Setup => SETUP_ATTEMPTS_GLOBAL,
        }
    }
}

struct Throttle {
    per_ip: BTreeMap<(AuthBucket, String), (std::time::Instant, u8)>,
    global: BTreeMap<AuthBucket, (std::time::Instant, u8)>,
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
        kdf: Arc::new(tokio::sync::Semaphore::new(2)),
        dist: Arc::new(dist),
        origin: Arc::new(origin),
        throttle: Arc::new(Mutex::new(Throttle {
            per_ip: BTreeMap::new(),
            global: BTreeMap::new(),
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
        .route("/web/password", post(set_password))
        .route("/web/logout", post(logout))
        .route("/web/admin", get(admin).post(add_account))
        .route("/web/admin/:id", axum::routing::delete(revoke_account))
        .route("/web/admin/:id/rotate", post(rotate_account))
        .route(
            "/web/admin/:id/recovery",
            axum::routing::delete(disable_recovery),
        )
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

fn set_cookie(response: Response, secret: &str, max_age: i64) -> Response {
    set_named_cookie(response, COOKIE, secret, max_age)
}

fn set_named_cookie(mut response: Response, name: &str, secret: &str, max_age: i64) -> Response {
    let cookie =
        format!("{name}={secret}; Path=/; Max-Age={max_age}; HttpOnly; Secure; SameSite=Strict");
    if let Ok(value) = HeaderValue::from_str(&cookie) {
        response.headers_mut().append(header::SET_COOKIE, value);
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

fn source_ip(headers: &HeaderMap) -> String {
    headers
        .get("x-real-ip")
        .and_then(|v| v.to_str().ok())
        .filter(|value| {
            !value.is_empty() && value.len() <= 64 && value.bytes().all(|b| b.is_ascii_graphic())
        })
        .unwrap_or("unknown")
        .to_owned()
}

async fn limit_bucket(
    state: &WebState,
    headers: &HeaderMap,
    bucket: AuthBucket,
) -> Result<(), ApiError> {
    let source = (bucket, source_ip(headers));
    let mut throttle = state.throttle.lock().await;
    let now = std::time::Instant::now();
    let inside_window = |start| now.duration_since(start).as_secs() < AUTH_WINDOW_SECS;
    throttle
        .global
        .retain(|_, (start, _)| inside_window(*start));
    throttle
        .per_ip
        .retain(|_, (start, _)| inside_window(*start));

    if throttle
        .global
        .get(&bucket)
        .is_some_and(|(_, attempts)| *attempts >= bucket.global_limit())
        || throttle
            .per_ip
            .get(&source)
            .is_some_and(|(_, attempts)| *attempts >= AUTH_ATTEMPTS_PER_IP)
    {
        return Err(ApiError(StatusCode::TOO_MANY_REQUESTS));
    }
    if throttle.per_ip.len() >= 1024 && !throttle.per_ip.contains_key(&source) {
        return Err(ApiError(StatusCode::TOO_MANY_REQUESTS));
    }
    throttle.global.entry(bucket).or_insert((now, 0)).1 += 1;
    throttle.per_ip.entry(source).or_insert((now, 0)).1 += 1;
    Ok(())
}

async fn password_hash(
    state: &WebState,
    password: String,
    salt: Vec<u8>,
) -> Result<String, ApiError> {
    let permit = state
        .kdf
        .clone()
        .acquire_owned()
        .await
        .map_err(|_| ApiError::internal())?;
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        let salt = SaltString::encode_b64(&salt).map_err(|_| ApiError::internal())?;
        Argon2::default()
            .hash_password(password.as_bytes(), &salt)
            .map(|hash| hash.to_string())
            .map_err(|_| ApiError::internal())
    })
    .await
    .map_err(|_| ApiError::internal())?
}

async fn password_matches(
    state: &WebState,
    password: String,
    encoded: String,
) -> Result<bool, ApiError> {
    let permit = state
        .kdf
        .clone()
        .acquire_owned()
        .await
        .map_err(|_| ApiError::internal())?;
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        let parsed = PasswordHash::new(&encoded).map_err(|_| ApiError::internal())?;
        Ok(Argon2::default()
            .verify_password(password.as_bytes(), &parsed)
            .is_ok())
    })
    .await
    .map_err(|_| ApiError::internal())?
}

fn challenge_key(headers: &HeaderMap) -> Result<String, ApiError> {
    headers
        .get(header::COOKIE)
        .and_then(|v| v.to_str().ok())
        .and_then(|value| {
            value.split(';').find_map(|part| {
                let (name, value) = part.trim().split_once('=')?;
                (name == RESET_COOKIE
                    && value.len() == 43
                    && value
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b)))
                .then(|| digest(value))
            })
        })
        .ok_or_else(ApiError::unauthorized)
}

#[derive(Serialize)]
struct PasswordPrompt {
    needs_password: bool,
    member_name: String,
    code: Option<String>,
}

fn issue_challenge(next: &mut Workspace, id: &str, device: String) -> String {
    let secret = token();
    next.web
        .password_challenges
        .retain(|_, challenge| challenge.expires_at > Utc::now() && challenge.member_id != id);
    next.web.password_challenges.insert(
        digest(&secret),
        PasswordChallenge {
            member_id: id.to_owned(),
            device,
            expires_at: Utc::now() + Duration::minutes(RESET_MINUTES),
        },
    );
    secret
}

fn prompt_response(
    state: &WebState,
    store: &mut Option<Workspace>,
    next: Workspace,
    id: &str,
    challenge: String,
    code: Option<String>,
) -> Result<Response, ApiError> {
    let member_name = next
        .web
        .users
        .get(id)
        .ok_or_else(ApiError::unauthorized)?
        .member
        .name
        .clone();
    state.service.save(&next)?;
    *store = Some(next);
    let response = Json(PasswordPrompt {
        needs_password: true,
        member_name,
        code,
    })
    .into_response();
    Ok(set_named_cookie(
        response,
        RESET_COOKIE,
        &challenge,
        RESET_MINUTES * 60,
    ))
}

#[derive(Deserialize)]
struct Login {
    code: String,
    device: String,
}

fn recovery_matches(account: &Account, expected_digest: &str) -> bool {
    account.recovery_enabled
        && bool::from(
            account
                .code_hash
                .as_bytes()
                .ct_eq(expected_digest.as_bytes()),
        )
}

fn password_still_current(account: &Account, lookup: &str, hash: &str) -> bool {
    account.password_lookup.as_deref() == Some(lookup)
        && account.password_hash.as_deref() == Some(hash)
}

async fn login(
    State(state): State<WebState>,
    headers: HeaderMap,
    Json(request): Json<Login>,
) -> Result<Response, ApiError> {
    same_origin(&state, &headers)?;
    if request.code.len() > PASSWORD_MAX * 4 || request.code.chars().count() > PASSWORD_MAX {
        return Err(ApiError::unauthorized());
    }
    let device = label(&request.device)?;
    // Fast high-entropy recovery code check; never issue a board session from it.
    let recovery_digest = digest(&request.code);
    let recovery_id = {
        let store = state.service.workspace.lock().await;
        let workspace = store.as_ref().ok_or_else(ApiError::unauthorized)?;
        workspace.web.users.iter().find_map(|(id, account)| {
            recovery_matches(account, &recovery_digest).then(|| id.clone())
        })
    };
    if let Some(id) = recovery_id {
        limit_bucket(&state, &headers, AuthBucket::Recovery).await?;
        let mut store = state.service.workspace.lock().await;
        let mut next = store.as_ref().ok_or_else(ApiError::unauthorized)?.clone();
        // Rotation, deactivation, or revocation may have completed while rate
        // limiting. Validate again under the lock used to persist the challenge.
        if !next
            .web
            .users
            .get(&id)
            .is_some_and(|account| recovery_matches(account, &recovery_digest))
        {
            return Err(ApiError::unauthorized());
        }
        let challenge = issue_challenge(&mut next, &id, device);
        return prompt_response(&state, &mut store, next, &id, challenge, None);
    }

    limit_bucket(&state, &headers, AuthBucket::Password).await?;

    // Username-free lookup uses a workspace-keyed, memory-hard deterministic index;
    // the actual credential is stored only as a salted per-account Argon2id hash.
    let (id, lookup, password_hash) = {
        let salt = {
            let store = state.service.workspace.lock().await;
            store
                .as_ref()
                .and_then(|workspace| workspace.web.password_index_salt.clone())
                .ok_or_else(ApiError::unauthorized)?
        };
        let lookup = password_hash(&state, request.code.clone(), salt.as_bytes().to_vec()).await?;
        let store = state.service.workspace.lock().await;
        let workspace = store.as_ref().ok_or_else(ApiError::unauthorized)?;
        let match_account = workspace.web.users.iter().find(|(_, account)| {
            account
                .password_lookup
                .as_ref()
                .is_some_and(|expected| bool::from(expected.as_bytes().ct_eq(lookup.as_bytes())))
        });
        match match_account {
            Some((id, account)) => (
                id.clone(),
                lookup,
                account
                    .password_hash
                    .clone()
                    .ok_or_else(ApiError::unauthorized)?,
            ),
            None => return Err(ApiError::unauthorized()),
        }
    };
    if !password_matches(&state, request.code, password_hash.clone()).await? {
        return Err(ApiError::unauthorized());
    }
    let mut store = state.service.workspace.lock().await;
    let mut next = store.as_ref().ok_or_else(ApiError::unauthorized)?.clone();
    // A concurrent reset must not be bypassed by a request that verified the
    // old password before the reset committed and revoked prior sessions.
    if !next
        .web
        .users
        .get(&id)
        .is_some_and(|account| password_still_current(account, &lookup, &password_hash))
    {
        return Err(ApiError::unauthorized());
    }
    let cookie = add_session(&mut next, &id, device);
    publish_session(&state, &mut store, next, &cookie, None)
}

#[derive(Deserialize)]
struct SetPassword {
    password: String,
    confirm: String,
}

fn weak_password(password: &str) -> bool {
    let normalized = password.to_ascii_lowercase();
    matches!(
        normalized.as_str(),
        "000000" | "123456" | "111111" | "password" | "qwerty" | "12345678"
    ) || password.chars().count() >= PASSWORD_MIN
        && password
            .chars()
            .all(|character| character == password.chars().next().unwrap_or('\0'))
}

async fn set_password(
    State(state): State<WebState>,
    headers: HeaderMap,
    Json(request): Json<SetPassword>,
) -> Result<Response, ApiError> {
    same_origin(&state, &headers)?;
    let challenge = challenge_key(&headers)?;
    // Random or expired challenge cookies must not consume the credentialed
    // reset budget. Recheck under the save lock after the password work.
    {
        let store = state.service.workspace.lock().await;
        store
            .as_ref()
            .and_then(|workspace| workspace.web.password_challenges.get(&challenge))
            .filter(|item| item.expires_at > Utc::now())
            .ok_or_else(ApiError::unauthorized)?;
    }
    limit_bucket(&state, &headers, AuthBucket::Reset).await?;
    if request.password.chars().count() < PASSWORD_MIN
        || request.password.chars().count() > PASSWORD_MAX
        || request.password != request.confirm
    {
        return Err(ApiError::bad());
    }
    if weak_password(&request.password) {
        return Err(ApiError(StatusCode::UNPROCESSABLE_ENTITY));
    }
    let (id, device, index_salt) = {
        let mut store = state.service.workspace.lock().await;
        let workspace = store.as_ref().ok_or_else(ApiError::unauthorized)?;
        let pending = workspace
            .web
            .password_challenges
            .get(&challenge)
            .filter(|item| item.expires_at > Utc::now())
            .ok_or_else(ApiError::unauthorized)?;
        let id = pending.member_id.clone();
        let device = pending.device.clone();
        let index_salt = match &workspace.web.password_index_salt {
            Some(salt) => salt.clone(),
            None => {
                // Commit the initial index salt before any request starts its
                // KDF so parallel setups cannot strand one another's index.
                let salt = URL_SAFE_NO_PAD.encode(random_bytes::<16>());
                let mut next = workspace.clone();
                next.web.password_index_salt = Some(salt.clone());
                state.service.save(&next)?;
                *store = Some(next);
                salt
            }
        };
        (id, device, index_salt)
    };
    let candidate_digest = digest(&request.password);
    let (hashed, lookup) = tokio::try_join!(
        password_hash(
            &state,
            request.password.clone(),
            random_bytes::<16>().to_vec()
        ),
        password_hash(&state, request.password, index_salt.as_bytes().to_vec()),
    )?;
    let mut store = state.service.workspace.lock().await;
    let mut next = store.as_ref().ok_or_else(ApiError::unauthorized)?.clone();
    if !next.web.password_challenges.contains_key(&challenge) {
        return Err(ApiError::unauthorized());
    }
    if next.web.users.iter().any(|(other_id, account)| {
        recovery_matches(account, &candidate_digest)
            || (other_id != &id
                && account
                    .password_lookup
                    .as_ref()
                    .is_some_and(|old| bool::from(old.as_bytes().ct_eq(lookup.as_bytes()))))
    }) {
        return Err(ApiError::conflict());
    }
    let pending = next
        .web
        .password_challenges
        .remove(&challenge)
        .ok_or_else(ApiError::unauthorized)?;
    if pending.expires_at <= Utc::now() {
        return Err(ApiError::unauthorized());
    }
    let account = next
        .web
        .users
        .get_mut(&id)
        .ok_or_else(ApiError::unauthorized)?;
    account.password_hash = Some(hashed);
    account.password_lookup = Some(lookup);
    // Completing a new password or recovery reset revokes every older device
    // session; active legacy sessions remain untouched until this point.
    next.web
        .sessions
        .retain(|_, session| session.member_id != id);
    let cookie = add_session(&mut next, &id, device);
    let response = publish_session(&state, &mut store, next, &cookie, None)?;
    Ok(set_named_cookie(response, RESET_COOKIE, "", 0))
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
    limit_bucket(&state, &headers, AuthBucket::Setup).await?;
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
            password_hash: None,
            password_lookup: None,
            recovery_enabled: true,
        },
    );
    actor.device.clone_from(&device);
    record(
        &mut next,
        &actor,
        "Browser owner created".into(),
        String::new(),
    );
    let challenge = issue_challenge(&mut next, &id, device);
    prompt_response(&state, &mut store, next, &id, challenge, Some(code))
}

async fn recover(
    State(state): State<WebState>,
    headers: HeaderMap,
    Json(request): Json<Login>,
) -> Result<Response, ApiError> {
    same_origin(&state, &headers)?;
    limit_bucket(&state, &headers, AuthBucket::Setup).await?;
    verify_setup(&state, &request.code)?;
    let device = label(&request.device)?;
    let mut store = state.service.workspace.lock().await;
    let mut next = store.as_ref().ok_or_else(ApiError::unauthorized)?.clone();
    let owner = next
        .web
        .users
        .iter_mut()
        .find(|(_, a)| a.member.role == Role::Owner)
        .map(|(id, account)| (id.clone(), account))
        .ok_or_else(ApiError::unauthorized)?;
    let (id, owner) = owner;
    let mut actor = owner.member.clone();
    actor.device.clone_from(&device);
    let code = token();
    owner.code_hash = digest(&code);
    owner.recovery_enabled = true;
    record(
        &mut next,
        &actor,
        "Owner recovery code rotated; password reset required".into(),
        String::new(),
    );
    let challenge = issue_challenge(&mut next, &id, device);
    prompt_response(&state, &mut store, next, &id, challenge, Some(code))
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
        Some(code) => Json(serde_json::json!({"status": status, "code": code})).into_response(),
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
) -> Result<Json<Vec<AccountSummary>>, ApiError> {
    let store = state.service.workspace.lock().await;
    let workspace = store.as_ref().ok_or_else(ApiError::unauthorized)?;
    let actor = membership::manager(workspace, &headers)?;
    Ok(Json(
        workspace
            .web
            .users
            .values()
            .filter(|a| membership::can_view_account(actor.role, a.member.role))
            .map(|a| AccountSummary {
                member: a.member.clone(),
                has_password: a.password_hash.is_some(),
                recovery_enabled: a.recovery_enabled,
            })
            .collect(),
    ))
}

#[derive(Serialize)]
struct AccountSummary {
    member: Member,
    has_password: bool,
    recovery_enabled: bool,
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
    let actor = membership::manager(&next, &headers)?;
    if !membership::can_manage_account(actor.role, request.role)
        || next.web.users.len() >= MAX_MEMBERS
    {
        return Err(ApiError::forbidden());
    }
    let member = member(
        IdentityInput {
            name: request.name,
            device: "Browser".into(),
        },
        request.role,
    )?;
    if next.web.users.values().any(|a| {
        (membership::can_view_account(actor.role, a.member.role) || a.member.id == actor.id)
            && a.member.name.eq_ignore_ascii_case(&member.name)
    }) {
        return Err(ApiError::conflict());
    }
    let code = token();
    let preferences = membership::account_defaults(&next);
    next.web.users.insert(
        member.id.clone(),
        Account {
            member: member.clone(),
            code_hash: digest(&code),
            notifications: Default::default(),
            preferences: Some(preferences),
            preferences_revision: 0,
            password_hash: None,
            password_lookup: None,
            recovery_enabled: true,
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
    let actor = membership::manager(&next, &headers)?;
    let account = next
        .web
        .users
        .get_mut(&id)
        .filter(|a| membership::can_manage_account(actor.role, a.member.role))
        .ok_or_else(ApiError::missing)?;
    let code = token();
    account.code_hash = digest(&code);
    account.recovery_enabled = true;
    let member = account.member.clone();
    next.web
        .password_challenges
        .retain(|_, challenge| challenge.member_id != id);
    record(
        &mut next,
        &actor,
        format!("Recovery code rotated for {}", member.name),
        String::new(),
    );
    state.service.save(&next)?;
    *store = Some(next);
    Ok(Json(AccountCode { code, member }))
}

async fn disable_recovery(
    State(state): State<WebState>,
    headers: HeaderMap,
    RoutePath(id): RoutePath<String>,
) -> Result<StatusCode, ApiError> {
    same_origin(&state, &headers)?;
    let mut store = state.service.workspace.lock().await;
    let mut next = store.as_ref().ok_or_else(ApiError::unauthorized)?.clone();
    let actor = membership::manager(&next, &headers)?;
    let name = {
        let account = next
            .web
            .users
            .get_mut(&id)
            .filter(|a| membership::can_manage_account(actor.role, a.member.role))
            .ok_or_else(ApiError::missing)?;
        account.recovery_enabled = false;
        account.member.name.clone()
    };
    next.web
        .password_challenges
        .retain(|_, challenge| challenge.member_id != id);
    record(
        &mut next,
        &actor,
        format!("Recovery code disabled for {name}"),
        String::new(),
    );
    state.service.save(&next)?;
    *store = Some(next);
    Ok(StatusCode::NO_CONTENT)
}

async fn revoke_account(
    State(state): State<WebState>,
    headers: HeaderMap,
    RoutePath(id): RoutePath<String>,
) -> Result<StatusCode, ApiError> {
    same_origin(&state, &headers)?;
    let mut store = state.service.workspace.lock().await;
    let mut next = store.as_ref().ok_or_else(ApiError::unauthorized)?.clone();
    let actor = membership::manager(&next, &headers)?;
    let account = next
        .web
        .users
        .get(&id)
        .filter(|a| membership::can_manage_account(actor.role, a.member.role))
        .ok_or_else(ApiError::missing)?;
    let name = account.member.name.clone();
    next.web.users.remove(&id);
    next.web.sessions.retain(|_, s| s.member_id != id);
    next.web
        .password_challenges
        .retain(|_, challenge| challenge.member_id != id);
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
            .filter(|entry| !membership::recovery_activity(workspace, entry))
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
    let visible_ids: BTreeSet<_> = next
        .audit
        .iter()
        .rev()
        .filter(|entry| !membership::recovery_activity(&next, entry))
        .take(100)
        .map(|entry| entry.id.as_str())
        .collect();
    if selected.iter().any(|id| !visible_ids.contains(id.as_str())) {
        return Err(ApiError::conflict());
    }
    next.audit.retain(|entry| !selected.contains(&entry.id));
    state.service.save(&next)?;
    *store = Some(next);
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod credential_snapshot_tests {
    use super::*;

    #[test]
    fn in_flight_authentication_rejects_replaced_credentials() {
        let mut account: Account = serde_json::from_value(serde_json::json!({
            "member": { "id": "test", "name": "Test", "device": "Browser", "role": "dispatcher", "joined_at": "2026-01-01T00:00:00Z" },
            "code_hash": "old-recovery-digest",
            "password_hash": "old-password-hash",
            "password_lookup": "old-password-lookup"
        }))
        .expect("legacy account can be restored");

        assert!(recovery_matches(&account, "old-recovery-digest"));
        account.code_hash = "rotated-digest".into();
        assert!(!recovery_matches(&account, "old-recovery-digest"));
        assert!(recovery_matches(&account, "rotated-digest"));
        account.recovery_enabled = false;
        assert!(!recovery_matches(&account, "rotated-digest"));

        assert!(password_still_current(
            &account,
            "old-password-lookup",
            "old-password-hash"
        ));
        account.password_hash = Some("new-password-hash".into());
        assert!(!password_still_current(
            &account,
            "old-password-lookup",
            "old-password-hash"
        ));
    }
}

#[cfg(test)]
mod password_migration_tests {
    use super::*;

    #[test]
    fn legacy_accounts_keep_their_recovery_code_and_sessions() {
        // Shape written before password support. Deserialization must not force
        // existing team members to enroll again or drop their browser sessions.
        let legacy = serde_json::json!({
            "users": {"member-1": {
                "member": {"id":"member-1","name":"CI fixture","device":"Browser","role":"dispatcher","joined_at":"2026-01-01T00:00:00Z"},
                "code_hash":"legacy-code-digest"
            }},
            "sessions": {"session-digest": {
                "member_id":"member-1","device":"existing-browser","expires_at":"2099-01-01T00:00:00Z"
            }}
        });
        let migrated: Accounts =
            serde_json::from_value(legacy).expect("legacy Accounts shape must load");
        let account = migrated.users.get("member-1").expect("member preserved");
        assert_eq!(account.code_hash, "legacy-code-digest");
        assert!(account.recovery_enabled);
        assert!(account.password_hash.is_none());
        assert!(account.password_lookup.is_none());
        assert!(migrated.sessions.contains_key("session-digest"));
        assert!(migrated.password_challenges.is_empty());
    }
}
