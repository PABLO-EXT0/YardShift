use std::collections::{HashMap, VecDeque};
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{DefaultBodyLimit, Query, State};
use axum::http::{HeaderMap, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use rand::rngs::OsRng;
use serde::{Deserialize, Serialize};
use tokio::net::TcpListener;
use tokio::sync::{oneshot, watch, Mutex, OwnedSemaphorePermit, RwLock, Semaphore};
use x25519_dalek::{EphemeralSecret, PublicKey as X25519PublicKey};
use yardshift_core::model::FleetData;
use zeroize::Zeroizing;

use crate::crypto::{
    aead_decrypt, aead_encrypt, auth_header_sign_bytes, challenge_sign_bytes, constant_time_eq,
    decode_key_32, decode_nonce, derive_device_id, derive_session_keys, pair_pop_sign_bytes,
    random_nonce, random_token_b64, sync_message_sign_bytes, sync_transcript_hash,
    verify_signature_b64, DeviceIdentity, PROTOCOL_VERSION,
};
use crate::merge::{merge_fleet_data, MergeSummary};
use crate::pairing::{PairingError, PairingOffer, PairingSession, PeerRecord, PeerStore};

pub const DEFAULT_SYNC_PORT: u16 = 47931;
const CHALLENGE_TTL_SECS: i64 = 60;
const AUTH_CLOCK_SKEW_SECS: i64 = 120;
const MAX_BODY_BYTES: usize = 8 * 1024 * 1024; // 8 MiB
const MAX_PENDING_CHALLENGES: usize = 256;
const MAX_PENDING_CHALLENGES_PER_PEER: usize = 4;
const MAX_WS_CONNECTIONS: usize = 16;
const MAX_REPLAY_ENTRIES: usize = 4096;
const MAX_NONCE_HEADER_LEN: usize = 128;

const ROLE_CLIENT: &[u8] = b"yardshift-sync-client-v1";
const ROLE_SERVER: &[u8] = b"yardshift-sync-server-v1";

pub const HEADER_DEVICE_ID: &str = "x-yardshift-device-id";
pub const HEADER_TIMESTAMP: &str = "x-yardshift-timestamp";
pub const HEADER_NONCE: &str = "x-yardshift-nonce";
pub const HEADER_SIGNATURE: &str = "x-yardshift-signature";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct HealthResponse {
    pub app: String,
    pub version: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PairRequest {
    pub device_id: String,
    pub device_name: String,
    pub pubkey_b64: String,
    pub endpoint_url: String,
    pub one_time_token: String,
    #[serde(default)]
    pub confirm_code_6digit: Option<String>,
    pub signature_b64: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PairResponse {
    pub device_id: String,
    pub device_name: String,
    pub pubkey_b64: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SyncChallengeRequest {
    pub client_device_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SyncChallengeResponse {
    pub server_device_id: String,
    pub server_nonce_b64: String,
    pub server_ephemeral_pubkey_b64: String,
    pub timestamp_unix: i64,
    pub signature_b64: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SyncRequest {
    pub server_nonce_b64: String,
    pub client_device_id: String,
    pub client_nonce_b64: String,
    pub client_ephemeral_pubkey_b64: String,
    pub nonce_b64: String,
    pub ciphertext_b64: String,
    pub signature_b64: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SyncResponse {
    pub server_device_id: String,
    pub nonce_b64: String,
    pub ciphertext_b64: String,
    pub signature_b64: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChangesResponse {
    pub revision: u64,
    pub changed: bool,
}

#[derive(Debug, Deserialize)]
pub struct ChangesQuery {
    #[serde(default)]
    pub since_rev: u64,
    #[serde(default = "default_poll_timeout")]
    pub timeout_secs: u64,
}

fn default_poll_timeout() -> u64 {
    25
}

#[derive(Debug, Serialize)]
struct ErrorBody {
    error: String,
}

fn error_response(status: StatusCode, msg: impl Into<String>) -> Response {
    (status, Json(ErrorBody { error: msg.into() })).into_response()
}

struct ActiveChallenge {
    client_device_id: String,
    server_eph_secret: EphemeralSecret,
    server_eph_pub_b64: String,
    timestamp_unix: i64,
    expires_at_unix: i64,
}

#[derive(Clone)]
pub struct SyncServerConfig {
    pub bind_addr: SocketAddr,
    pub device_name: String,
}

impl SyncServerConfig {
    pub fn new(port: u16, device_name: impl Into<String>) -> Self {
        Self {
            bind_addr: SocketAddr::from(([0, 0, 0, 0], port)),
            device_name: device_name.into(),
        }
    }

    pub fn any_ephemeral(device_name: impl Into<String>) -> Self {
        Self {
            bind_addr: SocketAddr::from(([0, 0, 0, 0], 0)),
            device_name: device_name.into(),
        }
    }

    pub fn loopback_ephemeral(device_name: impl Into<String>) -> Self {
        Self {
            bind_addr: SocketAddr::from(([127, 0, 0, 1], 0)),
            device_name: device_name.into(),
        }
    }
}

struct ReplayCache {
    entries: HashMap<(String, String), i64>,
    order: VecDeque<((String, String), i64)>,
}

impl ReplayCache {
    fn new() -> Self {
        Self {
            entries: HashMap::new(),
            order: VecDeque::new(),
        }
    }

    fn check_and_insert(
        &mut self,
        device_id: &str,
        nonce: &str,
        now: i64,
        ttl_secs: i64,
    ) -> Result<(), StatusCode> {
        while let Some((old_key, exp)) = self.order.front() {
            if *exp < now {
                if let Some(&cur_exp) = self.entries.get(old_key) {
                    if cur_exp == *exp {
                        self.entries.remove(old_key);
                    }
                }
                self.order.pop_front();
            } else {
                break;
            }
        }
        let key = (device_id.to_string(), nonce.to_string());
        if self.entries.contains_key(&key) {
            return Err(StatusCode::UNAUTHORIZED);
        }
        if self.entries.len() >= MAX_REPLAY_ENTRIES {
            return Err(StatusCode::TOO_MANY_REQUESTS);
        }
        let expires_at = now.saturating_add(ttl_secs);
        self.entries.insert(key.clone(), expires_at);
        self.order.push_back((key, expires_at));
        Ok(())
    }
}

#[derive(Clone)]
pub struct SyncState {
    pub identity: DeviceIdentity,
    pub device_name: String,
    pub peers: Arc<RwLock<PeerStore>>,
    pub pairing: Arc<RwLock<Option<PairingSession>>>,
    pub data: Arc<RwLock<FleetData>>,
    challenges: Arc<RwLock<HashMap<String, ActiveChallenge>>>,
    replay_cache: Arc<Mutex<ReplayCache>>,
    ws_semaphore: Arc<Semaphore>,
    rev_tx: watch::Sender<u64>,
    peers_tx: watch::Sender<u64>,
}

impl SyncState {
    pub fn new(
        identity: DeviceIdentity,
        device_name: impl Into<String>,
        peers: PeerStore,
        initial_data: FleetData,
    ) -> Self {
        let (rev_tx, _) = watch::channel(initial_data.revision);
        let (peers_tx, _) = watch::channel(0u64);
        Self {
            identity,
            device_name: device_name.into(),
            peers: Arc::new(RwLock::new(peers)),
            pairing: Arc::new(RwLock::new(None)),
            data: Arc::new(RwLock::new(initial_data)),
            challenges: Arc::new(RwLock::new(HashMap::new())),
            replay_cache: Arc::new(Mutex::new(ReplayCache::new())),
            ws_semaphore: Arc::new(Semaphore::new(MAX_WS_CONNECTIONS)),
            rev_tx,
            peers_tx,
        }
    }

    pub fn subscribe_peers(&self) -> watch::Receiver<u64> {
        self.peers_tx.subscribe()
    }

    pub async fn start_pairing_session(
        &self,
        endpoint_url: impl Into<String>,
        tailscale_hint: Option<String>,
    ) -> PairingOffer {
        let session = PairingSession::new(
            &self.identity,
            self.device_name.clone(),
            endpoint_url,
            tailscale_hint,
        );
        let offer = session.offer().clone();
        *self.pairing.write().await = Some(session);
        offer
    }

    pub async fn install_pairing_session(&self, session: PairingSession) {
        *self.pairing.write().await = Some(session);
    }

    pub async fn get_data(&self) -> FleetData {
        self.data.read().await.clone()
    }

    pub async fn set_data(&self, new_data: FleetData) {
        let rev = new_data.revision;
        *self.data.write().await = new_data;
        self.rev_tx.send_replace(rev);
    }

    pub async fn merge_local(&self, incoming: &FleetData) -> (FleetData, MergeSummary) {
        let mut guard = self.data.write().await;
        let (merged, summary) = merge_fleet_data(&guard, incoming);
        if summary.changed {
            *guard = merged.clone();
            self.rev_tx.send_replace(merged.revision);
        }
        (merged, summary)
    }

    pub fn subscribe_revision(&self) -> watch::Receiver<u64> {
        self.rev_tx.subscribe()
    }
}

/// Build the Axum router for the YardShift sync server.
pub fn build_router(state: SyncState) -> Router {
    Router::new()
        .route("/health", get(handle_health))
        .route("/pair", post(handle_pair))
        .route("/sync/challenge", post(handle_sync_challenge))
        .route("/sync", post(handle_sync))
        .route("/changes", get(handle_changes))
        .route("/ws", get(handle_ws))
        .layer(DefaultBodyLimit::max(MAX_BODY_BYTES))
        .with_state(state)
}

pub struct SyncServerHandle {
    pub local_addr: SocketAddr,
    pub state: SyncState,
    shutdown_tx: Option<oneshot::Sender<()>>,
    join_handle: Option<tokio::task::JoinHandle<()>>,
}

impl SyncServerHandle {
    pub fn endpoint_url(&self) -> String {
        format!("http://{}", self.local_addr)
    }

    pub async fn shutdown(mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
        if let Some(handle) = self.join_handle.take() {
            let _ = handle.await;
        }
    }
}

/// Bind and spawn the sync HTTP server.
pub async fn start_server(
    config: SyncServerConfig,
    state: SyncState,
) -> Result<SyncServerHandle, std::io::Error> {
    let listener = TcpListener::bind(config.bind_addr).await?;
    let local_addr = listener.local_addr()?;
    let router = build_router(state.clone());
    let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();

    let join_handle = tokio::spawn(async move {
        let server = axum::serve(listener, router).with_graceful_shutdown(async move {
            let _ = shutdown_rx.await;
        });
        let _ = server.await;
    });

    Ok(SyncServerHandle {
        local_addr,
        state,
        shutdown_tx: Some(shutdown_tx),
        join_handle: Some(join_handle),
    })
}

async fn handle_health() -> Json<HealthResponse> {
    Json(HealthResponse {
        app: "yardshift".to_string(),
        version: PROTOCOL_VERSION.to_string(),
    })
}

async fn handle_pair(State(state): State<SyncState>, Json(req): Json<PairRequest>) -> Response {
    // Validate peer pubkey and derived device ID before consuming the session.
    let peer_pubkey = match decode_key_32(&req.pubkey_b64) {
        Ok(pk) => pk,
        Err(_) => return error_response(StatusCode::BAD_REQUEST, "invalid peer public key"),
    };
    let derived_id = derive_device_id(&peer_pubkey);
    if !constant_time_eq(derived_id.as_bytes(), req.device_id.as_bytes()) {
        return error_response(StatusCode::BAD_REQUEST, "peer device_id mismatch");
    }

    // Verify client proof-of-possession signature before consuming the pairing session.
    let pop_bytes = pair_pop_sign_bytes(
        &req.one_time_token,
        state.identity.device_id(),
        &derived_id,
        &req.pubkey_b64,
    );
    if verify_signature_b64(&peer_pubkey, &pop_bytes, &req.signature_b64).is_err() {
        return error_response(
            StatusCode::UNAUTHORIZED,
            "invalid pairing proof-of-possession signature",
        );
    }

    let now = chrono::Utc::now().timestamp();
    {
        let mut pairing_guard = state.pairing.write().await;
        let Some(session) = pairing_guard.as_mut() else {
            return error_response(StatusCode::FORBIDDEN, "no active pairing session");
        };
        if let Err(err) =
            session.verify_and_consume(&req.one_time_token, req.confirm_code_6digit.as_deref(), now)
        {
            let status = match err {
                PairingError::Expired => StatusCode::GONE,
                PairingError::AlreadyUsed => StatusCode::CONFLICT,
                PairingError::InvalidToken | PairingError::InvalidConfirmCode => {
                    StatusCode::UNAUTHORIZED
                }
                _ => StatusCode::BAD_REQUEST,
            };
            return error_response(status, err.to_string());
        }
    }

    let record = PeerRecord {
        device_id: derived_id,
        name: req.device_name,
        pubkey_b64: req.pubkey_b64,
        endpoint_url: req.endpoint_url,
        last_synced_at: None,
    };

    if let Err(err) = state.peers.write().await.upsert(record) {
        return error_response(StatusCode::INTERNAL_SERVER_ERROR, err.to_string());
    }
    state.peers_tx.send_modify(|n| *n = n.saturating_add(1));

    (
        StatusCode::OK,
        Json(PairResponse {
            device_id: state.identity.device_id().to_string(),
            device_name: state.device_name.clone(),
            pubkey_b64: state.identity.public_key_b64(),
        }),
    )
        .into_response()
}

async fn handle_sync_challenge(
    State(state): State<SyncState>,
    Json(req): Json<SyncChallengeRequest>,
) -> Response {
    // Only pinned paired peers can request a challenge.
    let known = state
        .peers
        .read()
        .await
        .get(&req.client_device_id)
        .is_some();
    if !known {
        return error_response(StatusCode::UNAUTHORIZED, "unknown peer");
    }

    let now = chrono::Utc::now().timestamp();
    let server_nonce_b64 = random_token_b64(32);
    let server_eph_secret = EphemeralSecret::random_from_rng(OsRng);
    let server_eph_pub = X25519PublicKey::from(&server_eph_secret);
    let server_eph_pub_b64 = B64.encode(server_eph_pub.as_bytes());

    let sign_bytes = challenge_sign_bytes(
        state.identity.device_id(),
        &req.client_device_id,
        &server_nonce_b64,
        &server_eph_pub_b64,
        now,
    );
    let signature_b64 = state.identity.sign_b64(&sign_bytes);

    {
        let mut challenges = state.challenges.write().await;
        challenges.retain(|_, c| c.expires_at_unix >= now);
        let peer_active = challenges
            .values()
            .filter(|c| c.client_device_id == req.client_device_id)
            .count();
        if peer_active >= MAX_PENDING_CHALLENGES_PER_PEER {
            return error_response(
                StatusCode::TOO_MANY_REQUESTS,
                "too many pending challenges for peer",
            );
        }
        if challenges.len() >= MAX_PENDING_CHALLENGES {
            return error_response(StatusCode::TOO_MANY_REQUESTS, "too many pending challenges");
        }
        challenges.insert(
            server_nonce_b64.clone(),
            ActiveChallenge {
                client_device_id: req.client_device_id,
                server_eph_secret,
                server_eph_pub_b64: server_eph_pub_b64.clone(),
                timestamp_unix: now,
                expires_at_unix: now + CHALLENGE_TTL_SECS,
            },
        );
    }

    (
        StatusCode::OK,
        Json(SyncChallengeResponse {
            server_device_id: state.identity.device_id().to_string(),
            server_nonce_b64,
            server_ephemeral_pubkey_b64: server_eph_pub_b64,
            timestamp_unix: now,
            signature_b64,
        }),
    )
        .into_response()
}

async fn handle_sync(State(state): State<SyncState>, Json(req): Json<SyncRequest>) -> Response {
    // 1. Verify peer is pinned.
    let peer = match state.peers.read().await.get(&req.client_device_id).cloned() {
        Some(p) => p,
        None => return error_response(StatusCode::UNAUTHORIZED, "unknown peer"),
    };
    let peer_pubkey = match peer.pubkey_bytes() {
        Ok(pk) => pk,
        Err(_) => return error_response(StatusCode::UNAUTHORIZED, "invalid pinned peer key"),
    };

    // 2. Peek challenge metadata without consuming so invalid signatures cannot burn it.
    let now = chrono::Utc::now().timestamp();
    let (challenge_client_id, server_eph_pub_b64, challenge_ts, challenge_exp) = {
        let challenges = state.challenges.read().await;
        let Some(c) = challenges.get(&req.server_nonce_b64) else {
            return error_response(StatusCode::UNAUTHORIZED, "invalid or expired challenge");
        };
        (
            c.client_device_id.clone(),
            c.server_eph_pub_b64.clone(),
            c.timestamp_unix,
            c.expires_at_unix,
        )
    };
    if now > challenge_exp {
        state.challenges.write().await.remove(&req.server_nonce_b64);
        return error_response(StatusCode::UNAUTHORIZED, "challenge expired");
    }
    if !constant_time_eq(
        challenge_client_id.as_bytes(),
        req.client_device_id.as_bytes(),
    ) {
        return error_response(
            StatusCode::UNAUTHORIZED,
            "challenge bound to different peer",
        );
    }

    // 3. Reconstruct transcript hash & verify client Ed25519 signature BEFORE consuming challenge.
    let transcript_hash = sync_transcript_hash(
        state.identity.device_id(),
        &req.client_device_id,
        &req.server_nonce_b64,
        &req.client_nonce_b64,
        &server_eph_pub_b64,
        &req.client_ephemeral_pubkey_b64,
        challenge_ts,
    );

    let client_sign_bytes = sync_message_sign_bytes(
        ROLE_CLIENT,
        &transcript_hash,
        &req.nonce_b64,
        &req.ciphertext_b64,
    );
    if verify_signature_b64(&peer_pubkey, &client_sign_bytes, &req.signature_b64).is_err() {
        return error_response(StatusCode::UNAUTHORIZED, "invalid client signature");
    }

    // Consume single-use challenge nonce only after verifying client signature.
    let challenge = match state.challenges.write().await.remove(&req.server_nonce_b64) {
        Some(c) => c,
        None => return error_response(StatusCode::UNAUTHORIZED, "invalid or expired challenge"),
    };
    if now > challenge.expires_at_unix {
        return error_response(StatusCode::UNAUTHORIZED, "challenge expired");
    }
    if !constant_time_eq(
        challenge.client_device_id.as_bytes(),
        req.client_device_id.as_bytes(),
    ) {
        return error_response(
            StatusCode::UNAUTHORIZED,
            "challenge bound to different peer",
        );
    }

    // 4. Perform ephemeral X25519 DH + derive directional keys.
    let client_eph_bytes = match decode_key_32(&req.client_ephemeral_pubkey_b64) {
        Ok(b) => b,
        Err(_) => return error_response(StatusCode::BAD_REQUEST, "invalid client ephemeral key"),
    };
    let client_eph_pub = X25519PublicKey::from(client_eph_bytes);
    let dh_secret = challenge.server_eph_secret.diffie_hellman(&client_eph_pub);
    if !dh_secret.was_contributory() {
        return error_response(
            StatusCode::BAD_REQUEST,
            "non-contributory client ephemeral key",
        );
    }
    let shared_secret = Zeroizing::new(dh_secret.to_bytes());

    let (c2s_key, s2c_key) = match derive_session_keys(&shared_secret, &transcript_hash) {
        Ok(keys) => keys,
        Err(_) => {
            return error_response(StatusCode::INTERNAL_SERVER_ERROR, "key derivation failed")
        }
    };

    // 5. Decrypt & authenticate client FleetData payload.
    let req_nonce = match decode_nonce(&req.nonce_b64) {
        Ok(n) => n,
        Err(_) => return error_response(StatusCode::BAD_REQUEST, "invalid nonce"),
    };
    let req_ciphertext = match B64.decode(req.ciphertext_b64.trim()) {
        Ok(ct) => ct,
        Err(_) => return error_response(StatusCode::BAD_REQUEST, "invalid ciphertext encoding"),
    };
    let plaintext = match aead_decrypt(&c2s_key, &req_nonce, &transcript_hash, &req_ciphertext) {
        Ok(pt) => pt,
        Err(_) => return error_response(StatusCode::UNAUTHORIZED, "decryption failed"),
    };

    let remote_data: FleetData = match serde_json::from_slice(&plaintext) {
        Ok(d) => d,
        Err(_) => return error_response(StatusCode::BAD_REQUEST, "invalid FleetData payload"),
    };

    // 6. Conflict-safe merge & broadcast revision if changed.
    let (merged, _summary) = state.merge_local(&remote_data).await;

    // 7. Record peer last_synced_at.
    let synced_ts = chrono::Utc::now().to_rfc3339();
    let _ = state
        .peers
        .write()
        .await
        .touch_synced(&req.client_device_id, synced_ts);

    // 8. Encrypt & sign merged FleetData back to client using s2c key.
    let resp_plain = match serde_json::to_vec(&merged) {
        Ok(b) => Zeroizing::new(b),
        Err(_) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, "serialization failed"),
    };
    let resp_nonce = random_nonce();
    let resp_nonce_b64 = B64.encode(resp_nonce);
    let resp_ct = match aead_encrypt(&s2c_key, &resp_nonce, &transcript_hash, &resp_plain) {
        Ok(ct) => ct,
        Err(_) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, "encryption failed"),
    };
    let resp_ct_b64 = B64.encode(&resp_ct);
    let server_sign_bytes =
        sync_message_sign_bytes(ROLE_SERVER, &transcript_hash, &resp_nonce_b64, &resp_ct_b64);
    let signature_b64 = state.identity.sign_b64(&server_sign_bytes);

    (
        StatusCode::OK,
        Json(SyncResponse {
            server_device_id: state.identity.device_id().to_string(),
            nonce_b64: resp_nonce_b64,
            ciphertext_b64: resp_ct_b64,
            signature_b64,
        }),
    )
        .into_response()
}

async fn verify_auth_headers(
    state: &SyncState,
    headers: &HeaderMap,
    path: &str,
    query: Option<&str>,
) -> Result<(), Response> {
    let device_id = headers
        .get(HEADER_DEVICE_ID)
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| error_response(StatusCode::UNAUTHORIZED, "missing device id header"))?;
    let ts_str = headers
        .get(HEADER_TIMESTAMP)
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| error_response(StatusCode::UNAUTHORIZED, "missing timestamp header"))?;
    let nonce = headers
        .get(HEADER_NONCE)
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| error_response(StatusCode::UNAUTHORIZED, "missing nonce header"))?;
    if nonce.is_empty() || nonce.len() > MAX_NONCE_HEADER_LEN {
        return Err(error_response(
            StatusCode::UNAUTHORIZED,
            "invalid nonce header",
        ));
    }
    let sig_b64 = headers
        .get(HEADER_SIGNATURE)
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| error_response(StatusCode::UNAUTHORIZED, "missing signature header"))?;

    let ts: i64 = ts_str
        .parse()
        .map_err(|_| error_response(StatusCode::UNAUTHORIZED, "invalid timestamp header"))?;
    let now = chrono::Utc::now().timestamp();
    if now.abs_diff(ts) > AUTH_CLOCK_SKEW_SECS as u64 {
        return Err(error_response(
            StatusCode::UNAUTHORIZED,
            "timestamp out of range",
        ));
    }

    let peer = state
        .peers
        .read()
        .await
        .get(device_id)
        .cloned()
        .ok_or_else(|| error_response(StatusCode::UNAUTHORIZED, "unknown peer"))?;
    let pubkey = peer
        .pubkey_bytes()
        .map_err(|_| error_response(StatusCode::UNAUTHORIZED, "invalid pinned key"))?;

    let path_and_query = match query {
        Some(q) if !q.is_empty() => format!("{path}?{q}"),
        _ => path.to_string(),
    };
    let msg = auth_header_sign_bytes(device_id, &path_and_query, ts, nonce);
    verify_signature_b64(&pubkey, &msg, sig_b64)
        .map_err(|_| error_response(StatusCode::UNAUTHORIZED, "invalid signature"))?;

    if let Err(status) = state.replay_cache.lock().await.check_and_insert(
        device_id,
        nonce,
        now,
        AUTH_CLOCK_SKEW_SECS + 1,
    ) {
        let msg = if status == StatusCode::TOO_MANY_REQUESTS {
            "replay cache full"
        } else {
            "replayed request nonce"
        };
        return Err(error_response(status, msg));
    }
    Ok(())
}

async fn handle_changes(
    State(state): State<SyncState>,
    headers: HeaderMap,
    uri: Uri,
    Query(query): Query<ChangesQuery>,
) -> Response {
    if let Err(resp) = verify_auth_headers(&state, &headers, uri.path(), uri.query()).await {
        return resp;
    }

    let mut rx = state.subscribe_revision();
    let current = *rx.borrow();
    if current > query.since_rev {
        return Json(ChangesResponse {
            revision: current,
            changed: true,
        })
        .into_response();
    }

    let wait_secs = query.timeout_secs.min(60);
    let wait_res = tokio::time::timeout(Duration::from_secs(wait_secs), rx.changed()).await;
    let rev = *rx.borrow();
    Json(ChangesResponse {
        revision: rev,
        changed: wait_res.is_ok() && rev > query.since_rev,
    })
    .into_response()
}

async fn handle_ws(
    State(state): State<SyncState>,
    headers: HeaderMap,
    uri: Uri,
    ws: WebSocketUpgrade,
) -> Response {
    if let Err(resp) = verify_auth_headers(&state, &headers, uri.path(), uri.query()).await {
        return resp;
    }
    let permit = match state.ws_semaphore.clone().try_acquire_owned() {
        Ok(p) => p,
        Err(_) => {
            return error_response(
                StatusCode::TOO_MANY_REQUESTS,
                "too many concurrent websocket connections",
            )
        }
    };
    let rx = state.subscribe_revision();
    ws.on_upgrade(move |socket| ws_loop(socket, rx, permit))
}

async fn ws_loop(
    mut socket: WebSocket,
    mut rx: watch::Receiver<u64>,
    _permit: OwnedSemaphorePermit,
) {
    let initial = *rx.borrow();
    if socket
        .send(Message::Text(format!(r#"{{"revision":{initial}}}"#)))
        .await
        .is_err()
    {
        return;
    }

    loop {
        tokio::select! {
            changed = rx.changed() => {
                if changed.is_err() {
                    break;
                }
                let rev = *rx.borrow();
                if socket
                    .send(Message::Text(format!(r#"{{"revision":{rev}}}"#)))
                    .await
                    .is_err()
                {
                    break;
                }
            }
            incoming = socket.recv() => {
                match incoming {
                    Some(Ok(Message::Ping(p))) => {
                        if socket.send(Message::Pong(p)).await.is_err() {
                            break;
                        }
                    }
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                    _ => {}
                }
            }
        }
    }
}

/// Optional local mDNS advertisement helper stub.
/// Kept dependency-free so builds succeed cleanly on Linux, Windows, and Android.
pub mod mdns {
    pub const SERVICE_TYPE: &str = "_yardshift._tcp.local.";

    #[derive(Debug, Clone)]
    pub struct MdnsAdvertisement {
        pub device_id: String,
        pub device_name: String,
        pub port: u16,
    }

    /// Start local mDNS advertisement if supported on the current target.
    /// Currently a clean no-op stub that returns the handle without failing.
    pub fn start_advertisement(
        device_id: impl Into<String>,
        device_name: impl Into<String>,
        port: u16,
    ) -> MdnsAdvertisement {
        MdnsAdvertisement {
            device_id: device_id.into(),
            device_name: device_name.into(),
            port,
        }
    }
}
