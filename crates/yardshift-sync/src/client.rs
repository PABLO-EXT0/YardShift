use std::time::Duration;

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use rand::rngs::OsRng;
use reqwest::Client;
use thiserror::Error;
use x25519_dalek::{EphemeralSecret, PublicKey as X25519PublicKey};
use yardshift_core::model::FleetData;
use zeroize::Zeroizing;

use crate::crypto::{
    aead_decrypt, aead_encrypt, auth_header_sign_bytes, challenge_sign_bytes, constant_time_eq,
    decode_key_32, decode_nonce, derive_device_id, derive_session_keys, pair_pop_sign_bytes,
    random_nonce, random_token_b64, sync_message_sign_bytes, sync_transcript_hash,
    verify_signature_b64, CryptoError, DeviceIdentity,
};
use crate::merge::{merge_fleet_data, MergeSummary};
use crate::pairing::{PairingError, PeerRecord, PeerStore};
use crate::server::{
    ChangesResponse, HealthResponse, PairRequest, PairResponse, SyncChallengeRequest,
    SyncChallengeResponse, SyncRequest, SyncResponse, HEADER_DEVICE_ID, HEADER_NONCE,
    HEADER_SIGNATURE, HEADER_TIMESTAMP,
};

const ROLE_CLIENT: &[u8] = b"yardshift-sync-client-v1";
const ROLE_SERVER: &[u8] = b"yardshift-sync-server-v1";

#[derive(Debug, Error)]
pub enum SyncClientError {
    #[error("HTTP error: {0}")]
    Http(#[from] reqwest::Error),
    #[error("server returned HTTP {status}: {body}")]
    ServerStatus { status: u16, body: String },
    #[error("crypto error: {0}")]
    Crypto(#[from] CryptoError),
    #[error("pairing error: {0}")]
    Pairing(#[from] PairingError),
    #[error("serialization error: {0}")]
    Serde(#[from] serde_json::Error),
    #[error("server identity mismatch")]
    ServerIdentityMismatch,
}

#[derive(Clone)]
pub struct SyncClient {
    http: Client,
    identity: DeviceIdentity,
    device_name: String,
    local_endpoint_url: String,
}

impl SyncClient {
    pub fn new(
        identity: DeviceIdentity,
        device_name: impl Into<String>,
        local_endpoint_url: impl Into<String>,
    ) -> Self {
        let http = Client::builder()
            .timeout(Duration::from_secs(35))
            .build()
            .unwrap_or_else(|_| Client::new());
        Self {
            http,
            identity,
            device_name: device_name.into(),
            local_endpoint_url: local_endpoint_url.into(),
        }
    }

    pub fn identity(&self) -> &DeviceIdentity {
        &self.identity
    }

    fn normalize_endpoint(endpoint: &str) -> &str {
        endpoint.trim_end_matches('/')
    }

    /// Query `GET /health` on a peer endpoint.
    pub async fn health(&self, endpoint: &str) -> Result<HealthResponse, SyncClientError> {
        let url = format!("{}/health", Self::normalize_endpoint(endpoint));
        let resp = self.http.get(&url).send().await?;
        let status = resp.status();
        if !status.is_success() {
            let body = resp.text().await.unwrap_or_default();
            return Err(SyncClientError::ServerStatus {
                status: status.as_u16(),
                body,
            });
        }
        Ok(resp.json::<HealthResponse>().await?)
    }

    /// Pair with a remote host using its one-time token (and optional 6-digit confirm code),
    /// verify the host's public key matches the required `expected_pubkey_b64`, send a
    /// client proof-of-possession signature, and pin the peer.
    pub async fn pair_with_offer(
        &self,
        endpoint: &str,
        one_time_token: &str,
        confirm_code_6digit: Option<&str>,
        expected_pubkey_b64: &str,
        peer_store: &mut PeerStore,
    ) -> Result<PeerRecord, SyncClientError> {
        let expected_trimmed = expected_pubkey_b64.trim();
        if expected_trimmed.is_empty() {
            return Err(SyncClientError::ServerIdentityMismatch);
        }
        let expected_pub = decode_key_32(expected_trimmed)?;
        let expected_host_id = derive_device_id(&expected_pub);

        let base = Self::normalize_endpoint(endpoint);
        let url = format!("{base}/pair");
        let client_pubkey_b64 = self.identity.public_key_b64();
        let pop_bytes = pair_pop_sign_bytes(
            one_time_token,
            &expected_host_id,
            self.identity.device_id(),
            &client_pubkey_b64,
        );
        let signature_b64 = self.identity.sign_b64(&pop_bytes);

        let req = PairRequest {
            device_id: self.identity.device_id().to_string(),
            device_name: self.device_name.clone(),
            pubkey_b64: client_pubkey_b64,
            endpoint_url: self.local_endpoint_url.clone(),
            one_time_token: one_time_token.to_string(),
            confirm_code_6digit: confirm_code_6digit.map(|s| s.to_string()),
            signature_b64,
        };

        let resp = self.http.post(&url).json(&req).send().await?;
        let status = resp.status();
        if !status.is_success() {
            let body = resp.text().await.unwrap_or_default();
            return Err(SyncClientError::ServerStatus {
                status: status.as_u16(),
                body,
            });
        }

        let pair_resp: PairResponse = resp.json().await?;
        let server_pub = decode_key_32(&pair_resp.pubkey_b64)?;
        let derived_id = derive_device_id(&server_pub);
        if !constant_time_eq(derived_id.as_bytes(), pair_resp.device_id.as_bytes()) {
            return Err(SyncClientError::ServerIdentityMismatch);
        }
        if !constant_time_eq(&expected_pub, &server_pub) {
            return Err(SyncClientError::ServerIdentityMismatch);
        }

        let record = PeerRecord {
            device_id: derived_id,
            name: pair_resp.device_name,
            pubkey_b64: pair_resp.pubkey_b64,
            endpoint_url: base.to_string(),
            last_synced_at: None,
        };
        peer_store.upsert(record.clone())?;
        Ok(record)
    }

    /// Perform a full mutual-Ed25519 + ephemeral-X25519 + ChaCha20-Poly1305 encrypted sync round-trip.
    pub async fn sync_once(
        &self,
        peer: &PeerRecord,
        local_data: &FleetData,
    ) -> Result<(FleetData, MergeSummary), SyncClientError> {
        let base = Self::normalize_endpoint(&peer.endpoint_url);
        let peer_pubkey = peer.pubkey_bytes()?;

        // 1. Request fresh server challenge (signed by server's Ed25519 key + ephemeral X25519 pubkey).
        let challenge_url = format!("{base}/sync/challenge");
        let challenge_req = SyncChallengeRequest {
            client_device_id: self.identity.device_id().to_string(),
        };
        let challenge_resp = self
            .http
            .post(&challenge_url)
            .json(&challenge_req)
            .send()
            .await?;
        let status = challenge_resp.status();
        if !status.is_success() {
            let body = challenge_resp.text().await.unwrap_or_default();
            return Err(SyncClientError::ServerStatus {
                status: status.as_u16(),
                body,
            });
        }
        let challenge: SyncChallengeResponse = challenge_resp.json().await?;

        if !constant_time_eq(
            challenge.server_device_id.as_bytes(),
            peer.device_id.as_bytes(),
        ) {
            return Err(SyncClientError::ServerIdentityMismatch);
        }

        // Verify server challenge signature against pinned Ed25519 pubkey.
        let ch_sign_bytes = challenge_sign_bytes(
            &challenge.server_device_id,
            self.identity.device_id(),
            &challenge.server_nonce_b64,
            &challenge.server_ephemeral_pubkey_b64,
            challenge.timestamp_unix,
        );
        verify_signature_b64(&peer_pubkey, &ch_sign_bytes, &challenge.signature_b64)?;

        // 2. Generate client ephemeral X25519 keypair & compute shared secret.
        let server_eph_bytes = decode_key_32(&challenge.server_ephemeral_pubkey_b64)?;
        let server_eph_pub = X25519PublicKey::from(server_eph_bytes);
        let client_eph_secret = EphemeralSecret::random_from_rng(OsRng);
        let client_eph_pub = X25519PublicKey::from(&client_eph_secret);
        let client_eph_pub_b64 = B64.encode(client_eph_pub.as_bytes());
        let client_nonce_b64 = random_token_b64(32);

        let dh_secret = client_eph_secret.diffie_hellman(&server_eph_pub);
        if !dh_secret.was_contributory() {
            return Err(CryptoError::NonContributoryKey.into());
        }
        let shared_secret = Zeroizing::new(dh_secret.to_bytes());

        let transcript_hash = sync_transcript_hash(
            &peer.device_id,
            self.identity.device_id(),
            &challenge.server_nonce_b64,
            &client_nonce_b64,
            &challenge.server_ephemeral_pubkey_b64,
            &client_eph_pub_b64,
            challenge.timestamp_unix,
        );

        let (c2s_key, s2c_key) = derive_session_keys(&shared_secret, &transcript_hash)?;

        // 3. Encrypt local FleetData & sign transcript.
        let local_plain = Zeroizing::new(serde_json::to_vec(local_data)?);
        let req_nonce = random_nonce();
        let req_nonce_b64 = B64.encode(req_nonce);
        let req_ct = aead_encrypt(&c2s_key, &req_nonce, &transcript_hash, &local_plain)?;
        let req_ct_b64 = B64.encode(&req_ct);

        let client_sign_bytes =
            sync_message_sign_bytes(ROLE_CLIENT, &transcript_hash, &req_nonce_b64, &req_ct_b64);
        let signature_b64 = self.identity.sign_b64(&client_sign_bytes);

        let sync_url = format!("{base}/sync");
        let sync_req = SyncRequest {
            server_nonce_b64: challenge.server_nonce_b64,
            client_device_id: self.identity.device_id().to_string(),
            client_nonce_b64,
            client_ephemeral_pubkey_b64: client_eph_pub_b64,
            nonce_b64: req_nonce_b64,
            ciphertext_b64: req_ct_b64,
            signature_b64,
        };

        let sync_http_resp = self.http.post(&sync_url).json(&sync_req).send().await?;
        let status = sync_http_resp.status();
        if !status.is_success() {
            let body = sync_http_resp.text().await.unwrap_or_default();
            return Err(SyncClientError::ServerStatus {
                status: status.as_u16(),
                body,
            });
        }
        let sync_resp: SyncResponse = sync_http_resp.json().await?;

        if !constant_time_eq(
            sync_resp.server_device_id.as_bytes(),
            peer.device_id.as_bytes(),
        ) {
            return Err(SyncClientError::ServerIdentityMismatch);
        }

        // 4. Verify server response signature & decrypt with s2c key.
        let server_sign_bytes = sync_message_sign_bytes(
            ROLE_SERVER,
            &transcript_hash,
            &sync_resp.nonce_b64,
            &sync_resp.ciphertext_b64,
        );
        verify_signature_b64(&peer_pubkey, &server_sign_bytes, &sync_resp.signature_b64)?;

        let resp_nonce = decode_nonce(&sync_resp.nonce_b64)?;
        let resp_ct = B64
            .decode(sync_resp.ciphertext_b64.trim())
            .map_err(CryptoError::from)?;
        let resp_plain = aead_decrypt(&s2c_key, &resp_nonce, &transcript_hash, &resp_ct)?;
        let remote_merged: FleetData = serde_json::from_slice(&resp_plain)?;

        // 5. Merge locally to compute exact summary relative to caller's local_data.
        Ok(merge_fleet_data(local_data, &remote_merged))
    }

    /// Authenticated long-poll against `GET /changes` to wait for revision advances.
    pub async fn wait_for_changes(
        &self,
        peer: &PeerRecord,
        since_rev: u64,
        timeout_secs: u64,
    ) -> Result<ChangesResponse, SyncClientError> {
        let base = Self::normalize_endpoint(&peer.endpoint_url);
        let path_and_query = format!("/changes?since_rev={since_rev}&timeout_secs={timeout_secs}");
        let url = format!("{base}{path_and_query}");
        let ts = chrono::Utc::now().timestamp();
        let nonce = random_token_b64(16);
        let sign_bytes =
            auth_header_sign_bytes(self.identity.device_id(), &path_and_query, ts, &nonce);
        let sig_b64 = self.identity.sign_b64(&sign_bytes);

        let resp = self
            .http
            .get(&url)
            .header(HEADER_DEVICE_ID, self.identity.device_id())
            .header(HEADER_TIMESTAMP, ts.to_string())
            .header(HEADER_NONCE, nonce)
            .header(HEADER_SIGNATURE, sig_b64)
            .send()
            .await?;

        let status = resp.status();
        if !status.is_success() {
            let body = resp.text().await.unwrap_or_default();
            return Err(SyncClientError::ServerStatus {
                status: status.as_u16(),
                body,
            });
        }
        Ok(resp.json::<ChangesResponse>().await?)
    }
}
