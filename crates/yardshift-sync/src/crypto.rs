use std::fs;
use std::path::Path;

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{ChaCha20Poly1305, Nonce};
use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use hkdf::Hkdf;
use rand::rngs::OsRng;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256, Sha512};
use subtle::ConstantTimeEq;
use thiserror::Error;
use x25519_dalek::{EphemeralSecret, PublicKey as X25519PublicKey, StaticSecret};
use zeroize::{Zeroize, Zeroizing};

pub const PROTOCOL_VERSION: u32 = 1;
pub const NONCE_LEN: usize = 12;
pub const KEY_LEN: usize = 32;
pub const PUBKEY_LEN: usize = 32;
pub const SIG_LEN: usize = 64;

const ENVELOPE_DOMAIN: &[u8] = b"yardshift-envelope-v1";
const SESSION_C2S_INFO: &[u8] = b"yardshift-sync-v1-c2s";
const SESSION_S2C_INFO: &[u8] = b"yardshift-sync-v1-s2c";

#[derive(Debug, Error)]
pub enum CryptoError {
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("serialization error: {0}")]
    Serde(#[from] serde_json::Error),
    #[error("invalid base64 encoding: {0}")]
    Base64(#[from] base64::DecodeError),
    #[error("invalid key length: expected {expected}, got {actual}")]
    InvalidKeyLength { expected: usize, actual: usize },
    #[error("invalid public key")]
    InvalidPublicKey,
    #[error("invalid signature format")]
    InvalidSignatureFormat,
    #[error("signature verification failed")]
    SignatureInvalid,
    #[error("device ID does not match public key")]
    DeviceIdMismatch,
    #[error("unsupported protocol version: {0}")]
    UnsupportedVersion(u32),
    #[error("key derivation failed")]
    KdfFailed,
    #[error("encryption failed")]
    EncryptFailed,
    #[error("decryption failed or ciphertext tampered")]
    DecryptFailed,
    #[error("non-contributory X25519 shared secret")]
    NonContributoryKey,
}

#[derive(Debug, Serialize, Deserialize)]
struct PersistedIdentity {
    version: u32,
    device_id: String,
    secret_key_b64: String,
    public_key_b64: String,
}

/// Persistent Ed25519 device identity stored with 0600 permissions on Unix.
pub struct DeviceIdentity {
    device_id: String,
    signing_key: SigningKey,
}

impl Clone for DeviceIdentity {
    fn clone(&self) -> Self {
        let mut bytes = Zeroizing::new(self.signing_key.to_bytes());
        let signing_key = SigningKey::from_bytes(&bytes);
        bytes.zeroize();
        Self {
            device_id: self.device_id.clone(),
            signing_key,
        }
    }
}

impl std::fmt::Debug for DeviceIdentity {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DeviceIdentity")
            .field("device_id", &self.device_id)
            .field("public_key_b64", &self.public_key_b64())
            .finish_non_exhaustive()
    }
}

impl DeviceIdentity {
    /// Generate a fresh random Ed25519 device identity.
    pub fn generate() -> Self {
        let mut rng = OsRng;
        let signing_key = SigningKey::generate(&mut rng);
        let pubkey_bytes = signing_key.verifying_key().to_bytes();
        let device_id = derive_device_id(&pubkey_bytes);
        Self {
            device_id,
            signing_key,
        }
    }

    /// Load an existing identity from `path`, or generate and save a new one if absent.
    pub fn load_or_create(path: &Path) -> Result<Self, CryptoError> {
        if path.exists() {
            Self::load(path)
        } else {
            let identity = Self::generate();
            identity.save(path)?;
            Ok(identity)
        }
    }

    /// Load an identity from a JSON file.
    pub fn load(path: &Path) -> Result<Self, CryptoError> {
        let content = Zeroizing::new(fs::read_to_string(path)?);
        let persisted: PersistedIdentity = serde_json::from_str(&content)?;
        if persisted.version != PROTOCOL_VERSION {
            return Err(CryptoError::UnsupportedVersion(persisted.version));
        }

        let mut raw_secret = Zeroizing::new(B64.decode(persisted.secret_key_b64.trim())?);
        if raw_secret.len() != KEY_LEN {
            return Err(CryptoError::InvalidKeyLength {
                expected: KEY_LEN,
                actual: raw_secret.len(),
            });
        }
        let mut seed = Zeroizing::new([0u8; KEY_LEN]);
        seed.copy_from_slice(&raw_secret);
        raw_secret.zeroize();

        let signing_key = SigningKey::from_bytes(&seed);
        seed.zeroize();

        let derived_pub = signing_key.verifying_key().to_bytes();
        let expected_id = derive_device_id(&derived_pub);
        if !constant_time_eq(expected_id.as_bytes(), persisted.device_id.as_bytes()) {
            return Err(CryptoError::DeviceIdMismatch);
        }

        Ok(Self {
            device_id: expected_id,
            signing_key,
        })
    }

    /// Atomically persist the identity to `path` with mode 0600 on Unix.
    pub fn save(&self, path: &Path) -> Result<(), CryptoError> {
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent)?;
            }
        }

        let mut seed = Zeroizing::new(self.signing_key.to_bytes());
        let secret_key_b64 = Zeroizing::new(B64.encode(*seed));
        seed.zeroize();

        let persisted = PersistedIdentity {
            version: PROTOCOL_VERSION,
            device_id: self.device_id.clone(),
            secret_key_b64: (*secret_key_b64).clone(),
            public_key_b64: self.public_key_b64(),
        };
        let json = Zeroizing::new(serde_json::to_vec_pretty(&persisted)?);
        write_secret_file_atomic(path, &json)?;
        Ok(())
    }

    pub fn device_id(&self) -> &str {
        &self.device_id
    }

    pub fn public_key_bytes(&self) -> [u8; PUBKEY_LEN] {
        self.signing_key.verifying_key().to_bytes()
    }

    pub fn public_key_b64(&self) -> String {
        B64.encode(self.public_key_bytes())
    }

    pub fn verifying_key(&self) -> VerifyingKey {
        self.signing_key.verifying_key()
    }

    pub fn sign(&self, message: &[u8]) -> [u8; SIG_LEN] {
        self.signing_key.sign(message).to_bytes()
    }

    pub fn sign_b64(&self, message: &[u8]) -> String {
        B64.encode(self.sign(message))
    }

    /// Derive the static X25519 secret corresponding to this Ed25519 signing key
    /// via the RFC 8032 / Curve25519 birational map: SHA-512(seed)[0..32].
    pub fn to_x25519_static_secret(&self) -> StaticSecret {
        let mut seed = Zeroizing::new(self.signing_key.to_bytes());
        let mut hasher = Sha512::new();
        hasher.update(*seed);
        let mut digest = Zeroizing::new(<[u8; 64]>::from(hasher.finalize()));
        seed.zeroize();
        let mut scalar = Zeroizing::new([0u8; 32]);
        scalar.copy_from_slice(&digest[..32]);
        digest.zeroize();
        StaticSecret::from(*scalar)
    }
}

/// Write sensitive bytes atomically with mode 0600 on Unix.
pub fn write_secret_file_atomic(path: &Path, bytes: &[u8]) -> Result<(), std::io::Error> {
    use std::io::Write;

    let mut rand_bytes = [0u8; 16];
    OsRng.fill_bytes(&mut rand_bytes);
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("secret");
    let tmp_name = format!(".{file_name}.{}.tmp", hex_encode(&rand_bytes));
    let tmp_path = match path.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => parent.join(tmp_name),
        _ => std::path::PathBuf::from(tmp_name),
    };

    let write_res = (|| -> Result<(), std::io::Error> {
        #[cfg(unix)]
        let mut file = {
            use std::os::unix::fs::OpenOptionsExt;
            fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&tmp_path)?
        };
        #[cfg(not(unix))]
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)?;

        file.write_all(bytes)?;
        file.sync_all()?;
        Ok(())
    })();

    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }

    if let Err(err) = fs::rename(&tmp_path, path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let perms = fs::Permissions::from_mode(0o600);
        fs::set_permissions(path, perms)?;
    }
    Ok(())
}

/// Deterministic 32-hex-char device ID derived from SHA-256 of the Ed25519 public key.
pub fn derive_device_id(pubkey: &[u8; PUBKEY_LEN]) -> String {
    let digest = Sha256::digest(pubkey);
    hex_encode(&digest[..16])
}

/// Encode bytes as lowercase hex.
pub fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

/// Constant-time byte slice equality check.
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    bool::from(a.ct_eq(b))
}

/// Decode a base64-encoded 32-byte public key.
pub fn decode_key_32(b64: &str) -> Result<[u8; 32], CryptoError> {
    let bytes = B64.decode(b64.trim())?;
    if bytes.len() != 32 {
        return Err(CryptoError::InvalidKeyLength {
            expected: 32,
            actual: bytes.len(),
        });
    }
    let mut out = [0u8; 32];
    out.copy_from_slice(&bytes);
    Ok(out)
}

/// Decode a base64-encoded 12-byte ChaCha20-Poly1305 nonce.
pub fn decode_nonce(b64: &str) -> Result<[u8; NONCE_LEN], CryptoError> {
    let bytes = B64.decode(b64.trim())?;
    if bytes.len() != NONCE_LEN {
        return Err(CryptoError::InvalidKeyLength {
            expected: NONCE_LEN,
            actual: bytes.len(),
        });
    }
    let mut out = [0u8; NONCE_LEN];
    out.copy_from_slice(&bytes);
    Ok(out)
}

/// Parse an Ed25519 verifying key from base64.
pub fn parse_verifying_key_b64(b64: &str) -> Result<VerifyingKey, CryptoError> {
    let raw = decode_key_32(b64)?;
    VerifyingKey::from_bytes(&raw).map_err(|_| CryptoError::InvalidPublicKey)
}

/// Convert an Ed25519 public key into its Curve25519/X25519 Montgomery public key.
pub fn ed25519_pubkey_to_x25519(pubkey: &[u8; PUBKEY_LEN]) -> Result<X25519PublicKey, CryptoError> {
    let vk = VerifyingKey::from_bytes(pubkey).map_err(|_| CryptoError::InvalidPublicKey)?;
    Ok(X25519PublicKey::from(vk.to_montgomery().to_bytes()))
}

/// Verify a base64-encoded Ed25519 signature over `message`.
pub fn verify_signature_b64(
    pubkey_bytes: &[u8; PUBKEY_LEN],
    message: &[u8],
    sig_b64: &str,
) -> Result<(), CryptoError> {
    let vk = VerifyingKey::from_bytes(pubkey_bytes).map_err(|_| CryptoError::InvalidPublicKey)?;
    let sig_bytes = B64.decode(sig_b64.trim())?;
    if sig_bytes.len() != SIG_LEN {
        return Err(CryptoError::InvalidSignatureFormat);
    }
    let mut raw = [0u8; SIG_LEN];
    raw.copy_from_slice(&sig_bytes);
    let sig = Signature::from_bytes(&raw);
    vk.verify(message, &sig)
        .map_err(|_| CryptoError::SignatureInvalid)
}

/// Generate a cryptographically random 96-bit nonce.
pub fn random_nonce() -> [u8; NONCE_LEN] {
    let mut nonce = [0u8; NONCE_LEN];
    OsRng.fill_bytes(&mut nonce);
    nonce
}

/// Generate a cryptographically random 32-byte value encoded as standard base64.
pub fn random_token_b64(num_bytes: usize) -> String {
    let mut buf = vec![0u8; num_bytes];
    OsRng.fill_bytes(&mut buf);
    B64.encode(&buf)
}

/// Derive a 32-byte AEAD key via HKDF-SHA256 from a shared DH secret, salt, and info context.
pub fn derive_aead_key(
    shared_secret: &[u8; 32],
    salt: &[u8],
    info: &[u8],
) -> Result<Zeroizing<[u8; KEY_LEN]>, CryptoError> {
    let hk = Hkdf::<Sha256>::new(Some(salt), shared_secret);
    let mut okm = Zeroizing::new([0u8; KEY_LEN]);
    hk.expand(info, &mut *okm)
        .map_err(|_| CryptoError::KdfFailed)?;
    Ok(okm)
}

/// Encrypt plaintext with ChaCha20-Poly1305 and associated authenticated data.
pub fn aead_encrypt(
    key: &[u8; KEY_LEN],
    nonce_bytes: &[u8; NONCE_LEN],
    aad: &[u8],
    plaintext: &[u8],
) -> Result<Vec<u8>, CryptoError> {
    let cipher = ChaCha20Poly1305::new(key.into());
    let nonce = Nonce::from_slice(nonce_bytes);
    cipher
        .encrypt(
            nonce,
            Payload {
                msg: plaintext,
                aad,
            },
        )
        .map_err(|_| CryptoError::EncryptFailed)
}

/// Decrypt ciphertext with ChaCha20-Poly1305 and associated authenticated data.
pub fn aead_decrypt(
    key: &[u8; KEY_LEN],
    nonce_bytes: &[u8; NONCE_LEN],
    aad: &[u8],
    ciphertext: &[u8],
) -> Result<Zeroizing<Vec<u8>>, CryptoError> {
    let cipher = ChaCha20Poly1305::new(key.into());
    let nonce = Nonce::from_slice(nonce_bytes);
    let pt = cipher
        .decrypt(
            nonce,
            Payload {
                msg: ciphertext,
                aad,
            },
        )
        .map_err(|_| CryptoError::DecryptFailed)?;
    Ok(Zeroizing::new(pt))
}

/// Build the SHA-256 transcript hash binding the mutual ephemeral X25519 sync handshake.
pub fn sync_transcript_hash(
    server_device_id: &str,
    client_device_id: &str,
    server_nonce_b64: &str,
    client_nonce_b64: &str,
    server_eph_pub_b64: &str,
    client_eph_pub_b64: &str,
    timestamp_unix: i64,
) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(b"yardshift-sync-transcript-v1\0");
    h.update(server_device_id.as_bytes());
    h.update(b"\0");
    h.update(client_device_id.as_bytes());
    h.update(b"\0");
    h.update(server_nonce_b64.as_bytes());
    h.update(b"\0");
    h.update(client_nonce_b64.as_bytes());
    h.update(b"\0");
    h.update(server_eph_pub_b64.as_bytes());
    h.update(b"\0");
    h.update(client_eph_pub_b64.as_bytes());
    h.update(b"\0");
    h.update(timestamp_unix.to_be_bytes());
    h.finalize().into()
}

type SessionKeys = (Zeroizing<[u8; KEY_LEN]>, Zeroizing<[u8; KEY_LEN]>);

/// Derive directional ChaCha20-Poly1305 keys for client->server and server->client traffic.
pub fn derive_session_keys(
    shared_secret: &[u8; 32],
    transcript_hash: &[u8; 32],
) -> Result<SessionKeys, CryptoError> {
    let c2s = derive_aead_key(shared_secret, transcript_hash, SESSION_C2S_INFO)?;
    let s2c = derive_aead_key(shared_secret, transcript_hash, SESSION_S2C_INFO)?;
    Ok((c2s, s2c))
}

/// Build the canonical bytes signed by Ed25519 for a sync server challenge.
pub fn challenge_sign_bytes(
    server_device_id: &str,
    client_device_id: &str,
    server_nonce_b64: &str,
    server_eph_pub_b64: &str,
    timestamp_unix: i64,
) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(b"yardshift-challenge-v1\0");
    out.extend_from_slice(server_device_id.as_bytes());
    out.push(0);
    out.extend_from_slice(client_device_id.as_bytes());
    out.push(0);
    out.extend_from_slice(server_nonce_b64.as_bytes());
    out.push(0);
    out.extend_from_slice(server_eph_pub_b64.as_bytes());
    out.push(0);
    out.extend_from_slice(&timestamp_unix.to_be_bytes());
    out
}

/// Build the canonical bytes signed by Ed25519 over an encrypted sync payload.
pub fn sync_message_sign_bytes(
    role: &[u8],
    transcript_hash: &[u8; 32],
    nonce_b64: &str,
    ciphertext_b64: &str,
) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(role);
    out.push(0);
    out.extend_from_slice(transcript_hash);
    out.push(0);
    out.extend_from_slice(nonce_b64.as_bytes());
    out.push(0);
    out.extend_from_slice(ciphertext_b64.as_bytes());
    out
}

/// Build canonical bytes signed by the client during pairing to prove possession of its keypair.
pub fn pair_pop_sign_bytes(
    token: &str,
    host_device_id: &str,
    client_device_id: &str,
    client_pubkey_b64: &str,
) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(b"yardshift-pair-pop-v1\0");
    out.extend_from_slice(token.as_bytes());
    out.push(0);
    out.extend_from_slice(host_device_id.as_bytes());
    out.push(0);
    out.extend_from_slice(client_device_id.as_bytes());
    out.push(0);
    out.extend_from_slice(client_pubkey_b64.as_bytes());
    out
}

/// Build canonical bytes signed for authenticated long-poll / WebSocket requests.
pub fn auth_header_sign_bytes(
    device_id: &str,
    path_and_query: &str,
    timestamp_unix: i64,
    nonce: &str,
) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(b"yardshift-auth-v1\0");
    out.extend_from_slice(device_id.as_bytes());
    out.push(0);
    out.extend_from_slice(path_and_query.as_bytes());
    out.push(0);
    out.extend_from_slice(&timestamp_unix.to_be_bytes());
    out.push(0);
    out.extend_from_slice(nonce.as_bytes());
    out
}

/// Single-shot authenticated AEAD envelope using sender ephemeral X25519 DH +
/// recipient X25519 public key (derived from Ed25519) + HKDF-SHA256 + ChaCha20-Poly1305
/// + Ed25519 signature over the transcript.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EncryptedEnvelope {
    pub version: u32,
    pub sender_device_id: String,
    pub sender_pubkey_b64: String,
    pub ephemeral_pubkey_b64: String,
    pub nonce_b64: String,
    pub ciphertext_b64: String,
    pub timestamp_unix: i64,
    pub transcript_context: String,
    pub signature_b64: String,
}

fn envelope_transcript_hash(
    sender_device_id: &str,
    recipient_device_id: &str,
    eph_pub_b64: &str,
    nonce_b64: &str,
    timestamp_unix: i64,
    context: &str,
) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(ENVELOPE_DOMAIN);
    h.update(b"\0");
    h.update(sender_device_id.as_bytes());
    h.update(b"\0");
    h.update(recipient_device_id.as_bytes());
    h.update(b"\0");
    h.update(eph_pub_b64.as_bytes());
    h.update(b"\0");
    h.update(nonce_b64.as_bytes());
    h.update(b"\0");
    h.update(timestamp_unix.to_be_bytes());
    h.update(b"\0");
    h.update(context.as_bytes());
    h.finalize().into()
}

fn envelope_sign_bytes(transcript_hash: &[u8; 32], ciphertext: &[u8]) -> Vec<u8> {
    let ct_hash = Sha256::digest(ciphertext);
    let mut out = Vec::with_capacity(64);
    out.extend_from_slice(transcript_hash);
    out.extend_from_slice(&ct_hash);
    out
}

/// Seal `plaintext` into a signed, forward-secret-sender AEAD envelope addressed to `recipient_pubkey`.
pub fn seal_envelope(
    sender: &DeviceIdentity,
    recipient_pubkey: &[u8; PUBKEY_LEN],
    context: &str,
    timestamp_unix: i64,
    plaintext: &[u8],
) -> Result<EncryptedEnvelope, CryptoError> {
    let recipient_device_id = derive_device_id(recipient_pubkey);
    let recipient_x25519 = ed25519_pubkey_to_x25519(recipient_pubkey)?;

    let eph_secret = EphemeralSecret::random_from_rng(OsRng);
    let eph_public = X25519PublicKey::from(&eph_secret);
    let dh_secret = eph_secret.diffie_hellman(&recipient_x25519);
    if !dh_secret.was_contributory() {
        return Err(CryptoError::NonContributoryKey);
    }
    let shared = Zeroizing::new(dh_secret.to_bytes());

    let eph_pub_b64 = B64.encode(eph_public.as_bytes());
    let nonce_bytes = random_nonce();
    let nonce_b64 = B64.encode(nonce_bytes);

    let transcript_hash = envelope_transcript_hash(
        sender.device_id(),
        &recipient_device_id,
        &eph_pub_b64,
        &nonce_b64,
        timestamp_unix,
        context,
    );
    let key = derive_aead_key(&shared, &transcript_hash, ENVELOPE_DOMAIN)?;
    let ciphertext = aead_encrypt(&key, &nonce_bytes, &transcript_hash, plaintext)?;

    let sign_bytes = envelope_sign_bytes(&transcript_hash, &ciphertext);
    let signature_b64 = sender.sign_b64(&sign_bytes);

    Ok(EncryptedEnvelope {
        version: PROTOCOL_VERSION,
        sender_device_id: sender.device_id().to_string(),
        sender_pubkey_b64: sender.public_key_b64(),
        ephemeral_pubkey_b64: eph_pub_b64,
        nonce_b64,
        ciphertext_b64: B64.encode(&ciphertext),
        timestamp_unix,
        transcript_context: context.to_string(),
        signature_b64,
    })
}

/// Verify and decrypt an `EncryptedEnvelope` using the recipient's identity and the pinned sender pubkey.
pub fn open_envelope(
    recipient: &DeviceIdentity,
    expected_sender_pubkey: &[u8; PUBKEY_LEN],
    envelope: &EncryptedEnvelope,
) -> Result<Zeroizing<Vec<u8>>, CryptoError> {
    if envelope.version != PROTOCOL_VERSION {
        return Err(CryptoError::UnsupportedVersion(envelope.version));
    }

    let sender_pub = decode_key_32(&envelope.sender_pubkey_b64)?;
    if !constant_time_eq(&sender_pub, expected_sender_pubkey) {
        return Err(CryptoError::SignatureInvalid);
    }
    let expected_sender_id = derive_device_id(expected_sender_pubkey);
    if !constant_time_eq(
        expected_sender_id.as_bytes(),
        envelope.sender_device_id.as_bytes(),
    ) {
        return Err(CryptoError::DeviceIdMismatch);
    }

    let ciphertext = B64.decode(envelope.ciphertext_b64.trim())?;
    let transcript_hash = envelope_transcript_hash(
        &envelope.sender_device_id,
        recipient.device_id(),
        &envelope.ephemeral_pubkey_b64,
        &envelope.nonce_b64,
        envelope.timestamp_unix,
        &envelope.transcript_context,
    );

    let sign_bytes = envelope_sign_bytes(&transcript_hash, &ciphertext);
    verify_signature_b64(expected_sender_pubkey, &sign_bytes, &envelope.signature_b64)?;

    let eph_pub_bytes = decode_key_32(&envelope.ephemeral_pubkey_b64)?;
    let eph_pub = X25519PublicKey::from(eph_pub_bytes);
    let recipient_x25519 = recipient.to_x25519_static_secret();
    let dh_secret = recipient_x25519.diffie_hellman(&eph_pub);
    if !dh_secret.was_contributory() {
        return Err(CryptoError::NonContributoryKey);
    }
    let shared = Zeroizing::new(dh_secret.to_bytes());

    let key = derive_aead_key(&shared, &transcript_hash, ENVELOPE_DOMAIN)?;
    let nonce_bytes = decode_nonce(&envelope.nonce_b64)?;
    aead_decrypt(&key, &nonce_bytes, &transcript_hash, &ciphertext)
}
