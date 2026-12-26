use std::collections::BTreeMap;

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use minisign_verify::{PublicKey, Signature};
use semver::Version;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub const FEED_URL: &str =
    "https://raw.githubusercontent.com/PABLO-EXT0/YardShift/refs/heads/feed/latest.json";

pub const MINISIGN_PUBKEY_B64: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDJCMEZBNjk1ODQ3QzcxNDcKUldSSGNYeUVsYVlQS3pNMmlKREF2V2VTcUlUakExelp1aGsrOUpaZTNzQ09NMFIvMmdEZ3hRK2IK";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct UpdateInfo {
    pub available: bool,
    pub current_version: String,
    pub latest_version: Option<String>,
    pub notes: Option<String>,
    pub published_at: Option<String>,
    pub download_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct UpdateInstallResult {
    pub started: bool,
    pub message: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct FeedPlatformEntry {
    pub url: String,
    #[serde(default)]
    pub signature: Option<String>,
    #[serde(default)]
    pub sha256: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct FeedManifest {
    pub version: String,
    #[serde(default)]
    pub notes: Option<String>,
    #[serde(default)]
    pub pub_date: Option<String>,
    #[serde(default)]
    pub platforms: BTreeMap<String, FeedPlatformEntry>,
}

/// Decodes a base64-encoded minisign public key string into a `PublicKey`.
pub fn decode_minisign_pubkey(pubkey_b64: &str) -> Result<PublicKey, String> {
    let raw = B64
        .decode(pubkey_b64.trim())
        .map_err(|e| format!("Invalid minisign public key base64: {e}"))?;
    let text =
        String::from_utf8(raw).map_err(|e| format!("Invalid minisign public key UTF-8: {e}"))?;
    PublicKey::decode(&text).map_err(|e| format!("Invalid minisign public key format: {e}"))
}

/// Verifies a base64-encoded minisign signature against `data`, `pubkey_b64`,
/// and the `version:<expected_version>` field in the trusted comment.
pub fn verify_minisign_signature(
    pubkey_b64: &str,
    data: &[u8],
    signature_b64: &str,
    expected_version: &str,
) -> Result<(), String> {
    let pk = decode_minisign_pubkey(pubkey_b64)?;
    let sig_bytes = B64
        .decode(signature_b64.trim())
        .map_err(|e| format!("Invalid minisign signature base64: {e}"))?;
    let sig_text = String::from_utf8(sig_bytes)
        .map_err(|e| format!("Invalid minisign signature UTF-8: {e}"))?;
    let sig = Signature::decode(&sig_text)
        .map_err(|e| format!("Invalid minisign signature format: {e}"))?;
    pk.verify(data, &sig, false)
        .map_err(|e| format!("Minisign signature verification failed: {e}"))?;
    let expected_tag = format!("version:{expected_version}");
    if !sig
        .trusted_comment()
        .split('\t')
        .any(|part| part == expected_tag)
    {
        return Err(format!(
            "Minisign signature trusted comment missing expected '{expected_tag}'"
        ));
    }
    Ok(())
}

/// Verifies that `data`'s SHA-256 digest matches `expected_hex` (case-insensitive).
pub fn verify_sha256_hex(data: &[u8], expected_hex: &str) -> Result<(), String> {
    let expected = expected_hex.trim().to_ascii_lowercase();
    if expected.len() != 64 || !expected.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err("Invalid expected SHA-256 hex digest".to_string());
    }
    let digest = Sha256::digest(data);
    let actual = digest
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    if !yardshift_sync::constant_time_eq(actual.as_bytes(), expected.as_bytes()) {
        return Err(format!(
            "SHA-256 mismatch: expected {expected}, got {actual}"
        ));
    }
    Ok(())
}

/// Parses a `latest.json` update manifest and compares semver against `current_version`.
pub fn parse_feed_manifest(
    json_bytes: &[u8],
    current_version: &str,
    platform_key: &str,
) -> Result<UpdateInfo, String> {
    let manifest: FeedManifest =
        serde_json::from_slice(json_bytes).map_err(|e| format!("Invalid update feed JSON: {e}"))?;

    let current = Version::parse(current_version.trim_start_matches('v'))
        .map_err(|e| format!("Invalid current version '{current_version}': {e}"))?;
    let latest = Version::parse(manifest.version.trim_start_matches('v'))
        .map_err(|e| format!("Invalid feed version '{}': {e}", manifest.version))?;

    let available = latest > current;
    let download_url = manifest
        .platforms
        .get(platform_key)
        .map(|entry| entry.url.clone());

    Ok(UpdateInfo {
        available,
        current_version: current.to_string(),
        latest_version: Some(latest.to_string()),
        notes: manifest.notes,
        published_at: manifest.pub_date,
        download_url,
    })
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub async fn check_for_updates(app: &tauri::AppHandle) -> Result<UpdateInfo, String> {
    use tauri_plugin_updater::UpdaterExt;

    let current_version = app.package_info().version.to_string();
    let updater = app
        .updater()
        .map_err(|e| format!("Updater initialization failed: {e}"))?;

    match updater
        .check()
        .await
        .map_err(|e| format!("Update check failed: {e}"))?
    {
        Some(update) => Ok(UpdateInfo {
            available: true,
            current_version,
            latest_version: Some(update.version.clone()),
            notes: update.body.clone(),
            published_at: update.date.map(|d| d.to_string()),
            download_url: Some(update.download_url.to_string()),
        }),
        None => Ok(UpdateInfo {
            available: false,
            current_version: current_version.clone(),
            latest_version: Some(current_version),
            notes: None,
            published_at: None,
            download_url: None,
        }),
    }
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub async fn install_update(app: &tauri::AppHandle) -> Result<UpdateInstallResult, String> {
    use tauri_plugin_updater::UpdaterExt;

    let updater = app
        .updater()
        .map_err(|e| format!("Updater initialization failed: {e}"))?;

    let Some(update) = updater
        .check()
        .await
        .map_err(|e| format!("Update check failed: {e}"))?
    else {
        return Ok(UpdateInstallResult {
            started: false,
            message: "Already on the latest version.".to_string(),
        });
    };

    let version = update.version.clone();
    update
        .download_and_install(|_chunk, _total| {}, || {})
        .await
        .map_err(|e| format!("Update install failed: {e}"))?;

    Ok(UpdateInstallResult {
        started: true,
        message: format!("Update {version} verified and installed. Restart to apply."),
    })
}

#[cfg(any(target_os = "android", target_os = "ios"))]
fn mobile_platform_key() -> &'static str {
    if cfg!(target_os = "android") {
        if cfg!(target_arch = "aarch64") {
            "android-aarch64"
        } else {
            "android-armv7"
        }
    } else {
        "ios-aarch64"
    }
}

#[cfg(any(target_os = "android", target_os = "ios"))]
pub async fn check_for_updates(app: &tauri::AppHandle) -> Result<UpdateInfo, String> {
    let current_version = app.package_info().version.to_string();
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(20))
        .build()
        .map_err(|e| format!("HTTP client error: {e}"))?;

    let bytes = client
        .get(FEED_URL)
        .send()
        .await
        .map_err(|e| format!("Failed to fetch update feed: {e}"))?
        .error_for_status()
        .map_err(|e| format!("Update feed returned error: {e}"))?
        .bytes()
        .await
        .map_err(|e| format!("Failed to read update feed body: {e}"))?;

    let mut info = parse_feed_manifest(&bytes, &current_version, mobile_platform_key())?;
    if info.download_url.is_none() {
        let fallback = parse_feed_manifest(&bytes, &current_version, "android")?;
        info.download_url = fallback.download_url;
    }
    Ok(info)
}

#[cfg(any(target_os = "android", target_os = "ios"))]
pub async fn install_update(app: &tauri::AppHandle) -> Result<UpdateInstallResult, String> {
    use tauri::Manager;

    let current_version = app.package_info().version.to_string();
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(60))
        .build()
        .map_err(|e| format!("HTTP client error: {e}"))?;

    let feed_bytes = client
        .get(FEED_URL)
        .send()
        .await
        .map_err(|e| format!("Failed to fetch update feed: {e}"))?
        .error_for_status()
        .map_err(|e| format!("Update feed returned error: {e}"))?
        .bytes()
        .await
        .map_err(|e| format!("Failed to read update feed body: {e}"))?;

    let manifest: FeedManifest = serde_json::from_slice(&feed_bytes)
        .map_err(|e| format!("Invalid update feed JSON: {e}"))?;

    let current = Version::parse(current_version.trim_start_matches('v'))
        .map_err(|e| format!("Invalid current version: {e}"))?;
    let latest = Version::parse(manifest.version.trim_start_matches('v'))
        .map_err(|e| format!("Invalid feed version: {e}"))?;

    if latest <= current {
        return Ok(UpdateInstallResult {
            started: false,
            message: "Already on the latest version.".to_string(),
        });
    }

    let entry = manifest
        .platforms
        .get(mobile_platform_key())
        .or_else(|| manifest.platforms.get("android"))
        .ok_or_else(|| "No signed Android package found in update feed.".to_string())?;

    let sig = entry
        .signature
        .as_deref()
        .ok_or_else(|| "Update entry is missing required minisign signature.".to_string())?;

    let pkg_bytes = client
        .get(&entry.url)
        .send()
        .await
        .map_err(|e| format!("Failed to download update package: {e}"))?
        .error_for_status()
        .map_err(|e| format!("Update download returned error: {e}"))?
        .bytes()
        .await
        .map_err(|e| format!("Failed to read update package bytes: {e}"))?;

    if let Some(expected_sha) = entry.sha256.as_deref() {
        verify_sha256_hex(&pkg_bytes, expected_sha)?;
    }
    verify_minisign_signature(MINISIGN_PUBKEY_B64, &pkg_bytes, sig, &latest.to_string())?;

    let cache_dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| format!("Failed to resolve app cache dir: {e}"))?;
    std::fs::create_dir_all(&cache_dir).map_err(|e| format!("Failed to create cache dir: {e}"))?;
    let apk_path = cache_dir.join("update.apk");
    yardshift_core::write_atomic(&apk_path, &pkg_bytes)
        .map_err(|e| format!("Failed to save verified update package: {e}"))?;

    #[cfg(target_os = "android")]
    {
        use tauri_plugin_yardshift_android::YardShiftAndroidExt;
        let handle = app.clone();
        let started = tauri::async_runtime::spawn_blocking(move || {
            handle.yardshift_android().install_apk(&apk_path)
        })
        .await
        .map_err(|e| format!("Installer task failed: {e}"))??;
        Ok(UpdateInstallResult {
            started,
            message: if started {
                "Follow Android's prompt to finish installing the update.".to_string()
            } else {
                "Allow YardShift to install apps on the Settings page that opened, then tap Install update again.".to_string()
            },
        })
    }
    #[cfg(not(target_os = "android"))]
    {
        Ok(UpdateInstallResult {
            started: true,
            message: format!(
                "Update {latest} downloaded and signature-verified at {}",
                apk_path.display()
            ),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn embedded_minisign_pubkey_decodes_cleanly() {
        let pk = decode_minisign_pubkey(MINISIGN_PUBKEY_B64);
        assert!(pk.is_ok(), "Embedded minisign pubkey must decode cleanly");
    }

    #[test]
    fn parse_feed_manifest_detects_newer_version() {
        let json = br#"{
            "version": "0.2.0",
            "notes": "Bug fixes",
            "pub_date": "2026-12-26T00:00:00Z",
            "platforms": {
                "android-aarch64": {
                    "url": "https://example.com/yardshift.apk",
                    "signature": "c2ln",
                    "sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
                }
            }
        }"#;

        let info = parse_feed_manifest(json, "0.1.0", "android-aarch64").unwrap();
        assert!(info.available);
        assert_eq!(info.current_version, "0.1.0");
        assert_eq!(info.latest_version.as_deref(), Some("0.2.0"));
        assert_eq!(
            info.download_url.as_deref(),
            Some("https://example.com/yardshift.apk")
        );

        let same = parse_feed_manifest(json, "0.2.0", "android-aarch64").unwrap();
        assert!(!same.available);
    }

    #[test]
    fn verify_sha256_hex_matches_and_rejects_mismatch() {
        let data = b"yardshift";
        let expected = Sha256::digest(data)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>();
        assert!(verify_sha256_hex(data, &expected).is_ok());
        assert!(verify_sha256_hex(b"tampered", &expected).is_err());
        assert!(verify_sha256_hex(data, "not-hex").is_err());
    }

    #[test]
    fn verify_minisign_signature_pins_trusted_comment_version() {
        const TEST_PUBKEY_B64: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDA4MDcwNjA1MDQwMzAyMDEKUldRQkFnTUVCUVlIQ0FPaEI3L3p6aEMrSFhEZEdPZEx3SmxuNU5Zd202VU5YeDNjaG1RU1ZURzQK";
        const TEST_SIG_V123_B64: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIG1pbmlzaWduIHRlc3Qga2V5ClJVUUJBZ01FQlFZSENNTnVPWTJNUHQ3OFQzRVYraE1RajdNWXFwSkljR251R1lScXNrZ3FPRTZOOGpXOHk3MzI0UjVhZzg1NmpCKzZMRmd3eUZDanZMMVRHOHZod2ZSNzVBcz0KdHJ1c3RlZCBjb21tZW50OiB0aW1lc3RhbXA6MTcwMDAwMDAwMAlmaWxlOnlhcmRzaGlmdC5hcGsJdmVyc2lvbjoxLjIuMwpvc2MzOFhiZExtblFMRUh1R3lhQldsVGdERmM3ekZFRnU3NjZ6K0xSRzJWaFRaUUUrbmpMMGw0MUgxbEQxT043RFByMFV6bWdITG5IaEFOTUwvWVZBdz09Cg==";
        const TEST_SIG_NO_VER_B64: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIG1pbmlzaWduIHRlc3Qga2V5ClJVUUJBZ01FQlFZSENNTnVPWTJNUHQ3OFQzRVYraE1RajdNWXFwSkljR251R1lScXNrZ3FPRTZOOGpXOHk3MzI0UjVhZzg1NmpCKzZMRmd3eUZDanZMMVRHOHZod2ZSNzVBcz0KdHJ1c3RlZCBjb21tZW50OiB0aW1lc3RhbXA6MTcwMDAwMDAwMAlmaWxlOnlhcmRzaGlmdC5hcGsKRFV6RFFQR3AzVCsrRWFOSGs1N0xmeHhrQjg4NHNEUFQ4YU5aSFk3YVNnZnBMWnh4Qk9INUVTckFCV0UweWxUN0J0QUNPQXF0b1lheWljeXh0YXBwQlE9PQo=";
        let payload = b"yardshift-test-payload";

        assert!(
            verify_minisign_signature(TEST_PUBKEY_B64, payload, TEST_SIG_V123_B64, "1.2.3").is_ok()
        );
        let err = verify_minisign_signature(TEST_PUBKEY_B64, payload, TEST_SIG_V123_B64, "1.2.4")
            .unwrap_err();
        assert!(err.contains("version:1.2.4"), "unexpected error: {err}");
        assert!(
            verify_minisign_signature(TEST_PUBKEY_B64, payload, TEST_SIG_V123_B64, "1.2").is_err()
        );
        assert!(
            verify_minisign_signature(TEST_PUBKEY_B64, payload, TEST_SIG_NO_VER_B64, "1.2.3")
                .is_err()
        );
    }
}
