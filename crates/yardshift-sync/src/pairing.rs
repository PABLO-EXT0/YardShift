use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use rand::rngs::OsRng;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::crypto::{
    constant_time_eq, decode_key_32, derive_device_id, write_secret_file_atomic, CryptoError,
    DeviceIdentity, PROTOCOL_VERSION,
};

pub const DEFAULT_PAIRING_TTL_SECS: i64 = 300; // 5 minutes

#[derive(Debug, Error)]
pub enum PairingError {
    #[error("pairing offer has expired")]
    Expired,
    #[error("pairing offer has already been used")]
    AlreadyUsed,
    #[error("invalid pairing token")]
    InvalidToken,
    #[error("invalid 6-digit confirmation code")]
    InvalidConfirmCode,
    #[error("no active pairing session")]
    NoActiveSession,
    #[error("peer public key error: {0}")]
    Crypto(#[from] CryptoError),
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("serialization error: {0}")]
    Serde(#[from] serde_json::Error),
}

/// JSON payload encoded into a pairing QR code or shared manually.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PairingOffer {
    pub version: u32,
    pub device_id: String,
    pub device_name: String,
    pub endpoint_url: String,
    #[serde(default)]
    pub alt_endpoints: Vec<String>,
    pub tailscale_hint: Option<String>,
    pub pubkey_b64: String,
    pub one_time_token: String,
    pub confirm_code_6digit: String,
    pub expires_at_unix: i64,
}

impl PairingOffer {
    /// Serialize the pairing offer as compact JSON suitable for QR code encoding.
    pub fn to_qr_json(&self) -> Result<String, PairingError> {
        Ok(serde_json::to_string(self)?)
    }

    /// Parse a pairing offer from QR code JSON.
    pub fn from_qr_json(json: &str) -> Result<Self, PairingError> {
        let offer: Self = serde_json::from_str(json)?;
        let pubkey = decode_key_32(&offer.pubkey_b64)?;
        let derived_id = derive_device_id(&pubkey);
        if !constant_time_eq(derived_id.as_bytes(), offer.device_id.as_bytes()) {
            return Err(PairingError::Crypto(CryptoError::DeviceIdMismatch));
        }
        Ok(offer)
    }

    pub fn is_expired(&self, now_unix: i64) -> bool {
        now_unix > self.expires_at_unix
    }
}

/// Single-use, time-bounded host pairing session.
#[derive(Debug, Clone)]
pub struct PairingSession {
    offer: PairingOffer,
    used: bool,
}

impl PairingSession {
    /// Start a new pairing session with default 5-minute TTL.
    pub fn new(
        identity: &DeviceIdentity,
        device_name: impl Into<String>,
        endpoint_url: impl Into<String>,
        tailscale_hint: Option<String>,
    ) -> Self {
        let now = chrono::Utc::now().timestamp();
        Self::new_with_ttl(
            identity,
            device_name,
            endpoint_url,
            tailscale_hint,
            now,
            DEFAULT_PAIRING_TTL_SECS,
        )
    }

    /// Start a new pairing session with explicit start timestamp and TTL.
    pub fn new_with_ttl(
        identity: &DeviceIdentity,
        device_name: impl Into<String>,
        endpoint_url: impl Into<String>,
        tailscale_hint: Option<String>,
        now_unix: i64,
        ttl_secs: i64,
    ) -> Self {
        let mut token_bytes = [0u8; 32];
        OsRng.fill_bytes(&mut token_bytes);
        let one_time_token = URL_SAFE_NO_PAD.encode(token_bytes);
        let confirm_code_6digit = generate_6digit_code();

        let offer = PairingOffer {
            version: PROTOCOL_VERSION,
            device_id: identity.device_id().to_string(),
            device_name: device_name.into(),
            endpoint_url: endpoint_url.into(),
            alt_endpoints: Vec::new(),
            tailscale_hint,
            pubkey_b64: identity.public_key_b64(),
            one_time_token,
            confirm_code_6digit,
            expires_at_unix: now_unix + ttl_secs,
        };

        Self { offer, used: false }
    }

    pub fn with_alt_endpoints(mut self, alts: Vec<String>) -> Self {
        self.offer.alt_endpoints = alts;
        self
    }

    pub fn offer(&self) -> &PairingOffer {
        &self.offer
    }

    pub fn is_used(&self) -> bool {
        self.used
    }

    /// Verify token (and optional 6-digit confirmation code) in constant time and consume the session.
    pub fn verify_and_consume(
        &mut self,
        token: &str,
        confirm_code: Option<&str>,
        now_unix: i64,
    ) -> Result<PairingOffer, PairingError> {
        if self.used {
            return Err(PairingError::AlreadyUsed);
        }
        if now_unix > self.offer.expires_at_unix {
            return Err(PairingError::Expired);
        }
        if !constant_time_eq(
            token.trim().as_bytes(),
            self.offer.one_time_token.as_bytes(),
        ) {
            return Err(PairingError::InvalidToken);
        }
        if let Some(code) = confirm_code {
            if !constant_time_eq(
                code.trim().as_bytes(),
                self.offer.confirm_code_6digit.as_bytes(),
            ) {
                return Err(PairingError::InvalidConfirmCode);
            }
        }
        self.used = true;
        Ok(self.offer.clone())
    }
}

/// Generate a uniformly distributed 6-digit confirmation code using CSPRNG rejection sampling.
fn generate_6digit_code() -> String {
    const LIMIT: u32 = 1_000_000;
    const ZONE: u32 = (u32::MAX / LIMIT) * LIMIT;
    loop {
        let mut buf = [0u8; 4];
        OsRng.fill_bytes(&mut buf);
        let n = u32::from_le_bytes(buf);
        if n < ZONE {
            return format!("{:06}", n % LIMIT);
        }
    }
}

/// Pinned paired peer record persisted in `paired_peers.json`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PeerRecord {
    pub device_id: String,
    pub name: String,
    pub pubkey_b64: String,
    pub endpoint_url: String,
    pub last_synced_at: Option<String>,
}

impl PeerRecord {
    pub fn pubkey_bytes(&self) -> Result<[u8; 32], CryptoError> {
        decode_key_32(&self.pubkey_b64)
    }

    pub fn validate(&self) -> Result<(), PairingError> {
        let pubkey = decode_key_32(&self.pubkey_b64)?;
        let derived = derive_device_id(&pubkey);
        if !constant_time_eq(derived.as_bytes(), self.device_id.as_bytes()) {
            return Err(PairingError::Crypto(CryptoError::DeviceIdMismatch));
        }
        Ok(())
    }
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct PersistedPeers {
    version: u32,
    peers: Vec<PeerRecord>,
}

/// Persistent store of pinned paired peers.
#[derive(Debug, Clone)]
pub struct PeerStore {
    path: Option<PathBuf>,
    peers: BTreeMap<String, PeerRecord>,
}

impl PeerStore {
    /// Create an in-memory peer store (does not write to disk).
    pub fn in_memory() -> Self {
        Self {
            path: None,
            peers: BTreeMap::new(),
        }
    }

    /// Load a peer store from `path`, returning an empty store if the file does not exist yet.
    pub fn load(path: impl Into<PathBuf>) -> Result<Self, PairingError> {
        let path = path.into();
        if !path.exists() {
            return Ok(Self {
                path: Some(path),
                peers: BTreeMap::new(),
            });
        }
        let raw = fs::read_to_string(&path)?;
        let persisted: PersistedPeers = serde_json::from_str(&raw)?;
        let mut peers = BTreeMap::new();
        for peer in persisted.peers {
            peer.validate()?;
            peers.insert(peer.device_id.clone(), peer);
        }
        Ok(Self {
            path: Some(path),
            peers,
        })
    }

    pub fn path(&self) -> Option<&Path> {
        self.path.as_deref()
    }

    /// Persist the peer store atomically if backed by a file path.
    pub fn save(&self) -> Result<(), PairingError> {
        let Some(path) = &self.path else {
            return Ok(());
        };
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent)?;
            }
        }
        let persisted = PersistedPeers {
            version: PROTOCOL_VERSION,
            peers: self.peers.values().cloned().collect(),
        };
        let bytes = serde_json::to_vec_pretty(&persisted)?;
        write_secret_file_atomic(path, &bytes)?;
        Ok(())
    }

    /// Insert or update a pinned peer record and persist if file-backed.
    pub fn upsert(&mut self, peer: PeerRecord) -> Result<(), PairingError> {
        peer.validate()?;
        self.peers.insert(peer.device_id.clone(), peer);
        self.save()
    }

    pub fn get(&self, device_id: &str) -> Option<&PeerRecord> {
        self.peers.get(device_id)
    }

    pub fn remove(&mut self, device_id: &str) -> Result<Option<PeerRecord>, PairingError> {
        let removed = self.peers.remove(device_id);
        if removed.is_some() {
            self.save()?;
        }
        Ok(removed)
    }

    pub fn list(&self) -> Vec<PeerRecord> {
        self.peers.values().cloned().collect()
    }

    pub fn touch_synced(
        &mut self,
        device_id: &str,
        timestamp_rfc3339: impl Into<String>,
    ) -> Result<bool, PairingError> {
        if let Some(peer) = self.peers.get_mut(device_id) {
            peer.last_synced_at = Some(timestamp_rfc3339.into());
            self.save()?;
            Ok(true)
        } else {
            Ok(false)
        }
    }
}
