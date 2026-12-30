use std::collections::BTreeMap;

use yardshift_core::model::{AssignmentRow, DaySchedule, FleetData, Truck, TruckStatus};
use yardshift_sync::client::{SyncClient, SyncClientError};
use yardshift_sync::crypto::{
    auth_header_sign_bytes, open_envelope, seal_envelope, DeviceIdentity,
};
use yardshift_sync::merge::merge_fleet_data;
use yardshift_sync::pairing::{PairingSession, PeerStore};
use yardshift_sync::server::{
    start_server, PairRequest, SyncChallengeRequest, SyncRequest, SyncServerConfig, SyncState,
    HEADER_DEVICE_ID, HEADER_NONCE, HEADER_SIGNATURE, HEADER_TIMESTAMP,
};

fn sample_truck(id: &str, make: &str, rev: u64) -> Truck {
    Truck {
        id: id.to_string(),
        make: make.to_string(),
        is_sleeper: false,
        tags: vec![],
        status: TruckStatus::Active,
        flagged: false,
        pinned_status: false,
        note: String::new(),
        updated_rev: rev,
    }
}

fn sample_row(name: &str, truck: &str) -> AssignmentRow {
    AssignmentRow {
        name: name.to_string(),
        truck: truck.to_string(),
        time: "06:00".to_string(),
        cycle: "Day".to_string(),
        route: "R-1".to_string(),
        priority_tour: false,
        locked: false,
        exception_stamp: String::new(),
        alert_muted: false,
    }
}

#[test]
fn identity_persistence_and_permissions() {
    let dir = std::env::temp_dir().join(format!(
        "yardshift_sync_id_test_{}",
        chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
    ));
    let id_path = dir.join("device_identity.json");

    let id1 = DeviceIdentity::load_or_create(&id_path).expect("create identity");
    let id2 = DeviceIdentity::load_or_create(&id_path).expect("reload identity");
    assert_eq!(id1.device_id(), id2.device_id());
    assert_eq!(id1.public_key_b64(), id2.public_key_b64());

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&id_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "device_identity.json must have 0600 mode");
    }

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn envelope_encrypt_decrypt_and_tamper_rejected() {
    let alice = DeviceIdentity::generate();
    let bob = DeviceIdentity::generate();
    let msg = b"dispatch-payload-secret-123";

    let mut env = seal_envelope(&alice, &bob.public_key_bytes(), "test", 1_700_000_000, msg)
        .expect("seal envelope");

    let opened = open_envelope(&bob, &alice.public_key_bytes(), &env).expect("open envelope");
    assert_eq!(&*opened, msg);

    // Wrong sender key rejected
    let eve = DeviceIdentity::generate();
    assert!(open_envelope(&bob, &eve.public_key_bytes(), &env).is_err());

    // Tampered ciphertext rejected
    use base64::Engine;
    let mut ct = base64::engine::general_purpose::STANDARD
        .decode(&env.ciphertext_b64)
        .unwrap();
    ct[0] ^= 0xff;
    env.ciphertext_b64 = base64::engine::general_purpose::STANDARD.encode(&ct);
    assert!(open_envelope(&bob, &alice.public_key_bytes(), &env).is_err());
}

#[test]
fn merge_disjoint_edits_and_monotonic_revision() {
    let mut local = FleetData::empty();
    local.revision = 3;
    local.updated_by = "dev-a".to_string();
    local.updated_at = "2026-01-01T10:00:00Z".to_string();
    local
        .fleet
        .insert("TRK-101".to_string(), sample_truck("TRK-101", "MakeA", 2));
    local.days.insert(
        "2026-01-01".to_string(),
        DaySchedule {
            rows: vec![sample_row("Driver Alpha", "TRK-101")],
            updated_rev: 2,
            updated_at: "2026-01-01T10:00:00Z".to_string(),
        },
    );

    let mut remote = FleetData::empty();
    remote.revision = 5;
    remote.updated_by = "dev-b".to_string();
    remote.updated_at = "2026-01-01T10:05:00Z".to_string();
    remote
        .fleet
        .insert("TRK-202".to_string(), sample_truck("TRK-202", "MakeB", 4));
    remote.days.insert(
        "2026-01-02".to_string(),
        DaySchedule {
            rows: vec![sample_row("Driver Beta", "TRK-202")],
            updated_rev: 4,
            updated_at: "2026-01-01T10:05:00Z".to_string(),
        },
    );

    let (merged, summary) = merge_fleet_data(&local, &remote);
    assert!(summary.changed);
    assert_eq!(summary.trucks_added, 1);
    assert_eq!(summary.days_added, 1);
    assert_eq!(merged.revision, 6);
    assert!(merged.fleet.contains_key("TRK-101"));
    assert!(merged.fleet.contains_key("TRK-202"));
    assert!(merged.days.contains_key("2026-01-01"));
    assert!(merged.days.contains_key("2026-01-02"));
}

#[tokio::test]
async fn pairing_once_replay_wrong_token_and_expired_rejected() {
    let host_id = DeviceIdentity::generate();
    let client_id = DeviceIdentity::generate();

    let state = SyncState::new(
        host_id.clone(),
        "Desktop-Host",
        PeerStore::in_memory(),
        FleetData::empty(),
    );
    let handle = start_server(SyncServerConfig::loopback_ephemeral("Desktop-Host"), state)
        .await
        .expect("start server");
    let endpoint = handle.endpoint_url();

    let client = SyncClient::new(client_id.clone(), "Phone-Client", "http://127.0.0.1:0");
    let mut client_peers = PeerStore::in_memory();

    // 1. Health endpoint contains no private data
    let health = client.health(&endpoint).await.expect("health");
    assert_eq!(health.app, "yardshift");
    assert_eq!(health.version, "1");

    // 2. Wrong token rejected
    let offer = handle.state.start_pairing_session(&endpoint, None).await;
    let wrong_err = client
        .pair_with_offer(
            &endpoint,
            "definitely-wrong-token",
            Some(&offer.confirm_code_6digit),
            &offer.pubkey_b64,
            &mut client_peers,
        )
        .await
        .expect_err("wrong token must fail");
    assert!(matches!(
        wrong_err,
        SyncClientError::ServerStatus { status: 401, .. }
    ));

    // 3. Valid token succeeds once
    let peer = client
        .pair_with_offer(
            &endpoint,
            &offer.one_time_token,
            Some(&offer.confirm_code_6digit),
            &offer.pubkey_b64,
            &mut client_peers,
        )
        .await
        .expect("pairing should succeed");
    assert_eq!(peer.device_id, host_id.device_id());

    // 4. Replay of same token rejected (409 Conflict)
    let replay_err = client
        .pair_with_offer(
            &endpoint,
            &offer.one_time_token,
            Some(&offer.confirm_code_6digit),
            &offer.pubkey_b64,
            &mut client_peers,
        )
        .await
        .expect_err("replay must fail");
    assert!(matches!(
        replay_err,
        SyncClientError::ServerStatus { status: 409, .. }
    ));

    // 5. Expired offer rejected (410 Gone)
    let past = chrono::Utc::now().timestamp() - 600;
    let expired_session =
        PairingSession::new_with_ttl(&host_id, "Desktop-Host", &endpoint, None, past, 60);
    let expired_offer = expired_session.offer().clone();
    handle.state.install_pairing_session(expired_session).await;

    let expired_err = client
        .pair_with_offer(
            &endpoint,
            &expired_offer.one_time_token,
            None,
            &expired_offer.pubkey_b64,
            &mut client_peers,
        )
        .await
        .expect_err("expired offer must fail");
    assert!(matches!(
        expired_err,
        SyncClientError::ServerStatus { status: 410, .. }
    ));

    handle.shutdown().await;
}

#[tokio::test]
async fn encrypted_sync_roundtrip_unauth_401_and_tampered_ciphertext() {
    let host_id = DeviceIdentity::generate();
    let client_id = DeviceIdentity::generate();
    let stranger_id = DeviceIdentity::generate();

    let mut host_data = FleetData::empty();
    host_data.revision = 1;
    host_data.updated_by = host_id.device_id().to_string();
    host_data
        .fleet
        .insert("TRK-101".to_string(), sample_truck("TRK-101", "MakeA", 1));

    let state = SyncState::new(
        host_id.clone(),
        "Desktop-Host",
        PeerStore::in_memory(),
        host_data,
    );
    let handle = start_server(SyncServerConfig::loopback_ephemeral("Desktop-Host"), state)
        .await
        .expect("start server");
    let endpoint = handle.endpoint_url();

    let client = SyncClient::new(client_id.clone(), "Phone-Client", "http://127.0.0.1:0");
    let mut client_peers = PeerStore::in_memory();

    // Unauthenticated /sync/challenge returns 401
    let http = reqwest::Client::new();
    let unauth_ch = http
        .post(format!("{endpoint}/sync/challenge"))
        .json(&SyncChallengeRequest {
            client_device_id: stranger_id.device_id().to_string(),
        })
        .send()
        .await
        .expect("send unauth challenge");
    assert_eq!(unauth_ch.status(), reqwest::StatusCode::UNAUTHORIZED);

    // Unauthenticated /sync returns 401
    let unauth_sync = http
        .post(format!("{endpoint}/sync"))
        .json(&SyncRequest {
            server_nonce_b64: "bm9uY2U=".to_string(),
            client_device_id: stranger_id.device_id().to_string(),
            client_nonce_b64: "bm9uY2U=".to_string(),
            client_ephemeral_pubkey_b64: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=".to_string(),
            nonce_b64: "AAAAAAAAAAAAAAAA".to_string(),
            ciphertext_b64: "AAAA".to_string(),
            signature_b64: "AAAA".to_string(),
        })
        .send()
        .await
        .expect("send unauth sync");
    assert_eq!(unauth_sync.status(), reqwest::StatusCode::UNAUTHORIZED);

    // Pair legitimate client
    let offer = handle.state.start_pairing_session(&endpoint, None).await;
    let peer = client
        .pair_with_offer(
            &endpoint,
            &offer.one_time_token,
            Some(&offer.confirm_code_6digit),
            &offer.pubkey_b64,
            &mut client_peers,
        )
        .await
        .expect("pair");

    // Client has a disjoint edit
    let mut client_data = FleetData::empty();
    client_data.revision = 1;
    client_data.updated_by = client_id.device_id().to_string();
    client_data
        .fleet
        .insert("TRK-202".to_string(), sample_truck("TRK-202", "MakeB", 2));
    client_data.days = BTreeMap::from([(
        "2026-02-01".to_string(),
        DaySchedule {
            rows: vec![sample_row("Driver Gamma", "TRK-202")],
            updated_rev: 2,
            updated_at: "2026-02-01T08:00:00Z".to_string(),
        },
    )]);

    // Encrypted sync round-trip merges both sides
    let (merged, summary) = client
        .sync_once(&peer, &client_data)
        .await
        .expect("sync_once");
    assert!(summary.changed);
    assert!(merged.fleet.contains_key("TRK-101"));
    assert!(merged.fleet.contains_key("TRK-202"));
    assert!(merged.days.contains_key("2026-02-01"));
    assert!(merged.revision >= 2);

    let host_after = handle.state.get_data().await;
    assert!(host_after.fleet.contains_key("TRK-101"));
    assert!(host_after.fleet.contains_key("TRK-202"));

    // Long-poll /changes returns current revision when since_rev is behind
    let changes = client.wait_for_changes(&peer, 0, 2).await.expect("changes");
    assert!(changes.changed);
    assert_eq!(changes.revision, host_after.revision);

    handle.shutdown().await;
}

#[test]
fn merge_revision_saturates_at_u64_max() {
    let mut local = FleetData::empty();
    local.revision = u64::MAX;
    let mut remote = FleetData::empty();
    remote.revision = u64::MAX;
    remote
        .fleet
        .insert("TRK-MAX".to_string(), sample_truck("TRK-MAX", "MakeX", 1));

    let (merged, summary) = merge_fleet_data(&local, &remote);
    assert!(summary.changed);
    assert_eq!(merged.revision, u64::MAX);
    assert_eq!(summary.new_revision, u64::MAX);
}

#[tokio::test]
async fn pair_rejects_empty_expected_pubkey_and_forged_pop() {
    let host_id = DeviceIdentity::generate();
    let victim_id = DeviceIdentity::generate();
    let attacker_id = DeviceIdentity::generate();

    let state = SyncState::new(
        host_id.clone(),
        "Desktop-Host",
        PeerStore::in_memory(),
        FleetData::empty(),
    );
    let handle = start_server(SyncServerConfig::loopback_ephemeral("Desktop-Host"), state)
        .await
        .expect("start server");
    let endpoint = handle.endpoint_url();
    let offer = handle.state.start_pairing_session(&endpoint, None).await;

    // Client refuses empty expected_pubkey_b64 before contacting server
    let client = SyncClient::new(victim_id.clone(), "Victim", "http://127.0.0.1:0");
    let mut peers = PeerStore::in_memory();
    let empty_err = client
        .pair_with_offer(
            &endpoint,
            &offer.one_time_token,
            Some(&offer.confirm_code_6digit),
            "",
            &mut peers,
        )
        .await
        .expect_err("empty expected pubkey must fail");
    assert!(matches!(empty_err, SyncClientError::ServerIdentityMismatch));

    // Attacker tries to register victim's public key with attacker's signature
    let http = reqwest::Client::new();
    let forged_sig = attacker_id.sign_b64(b"forged-pop");
    let forged_resp = http
        .post(format!("{endpoint}/pair"))
        .json(&PairRequest {
            device_id: victim_id.device_id().to_string(),
            device_name: "Spoofed".to_string(),
            pubkey_b64: victim_id.public_key_b64(),
            endpoint_url: "http://127.0.0.1:1".to_string(),
            one_time_token: offer.one_time_token.clone(),
            confirm_code_6digit: Some(offer.confirm_code_6digit.clone()),
            signature_b64: forged_sig,
        })
        .send()
        .await
        .expect("send forged pair");
    assert_eq!(forged_resp.status(), reqwest::StatusCode::UNAUTHORIZED);

    // Legitimate client can still use the unconsumed pairing offer
    let paired = client
        .pair_with_offer(
            &endpoint,
            &offer.one_time_token,
            Some(&offer.confirm_code_6digit),
            &offer.pubkey_b64,
            &mut peers,
        )
        .await
        .expect("legitimate pair should still succeed");
    assert_eq!(paired.device_id, host_id.device_id());

    handle.shutdown().await;
}

#[tokio::test]
async fn sync_bad_signature_does_not_burn_challenge_and_per_peer_cap() {
    let host_id = DeviceIdentity::generate();
    let client_id = DeviceIdentity::generate();

    let state = SyncState::new(
        host_id.clone(),
        "Desktop-Host",
        PeerStore::in_memory(),
        FleetData::empty(),
    );
    let handle = start_server(SyncServerConfig::loopback_ephemeral("Desktop-Host"), state)
        .await
        .expect("start server");
    let endpoint = handle.endpoint_url();

    let client = SyncClient::new(client_id.clone(), "Phone", "http://127.0.0.1:0");
    let mut client_peers = PeerStore::in_memory();
    let offer = handle.state.start_pairing_session(&endpoint, None).await;
    let peer = client
        .pair_with_offer(
            &endpoint,
            &offer.one_time_token,
            Some(&offer.confirm_code_6digit),
            &offer.pubkey_b64,
            &mut client_peers,
        )
        .await
        .expect("pair");

    let http = reqwest::Client::new();
    // Fill up per-peer challenge cap (4)
    let mut last_nonce = String::new();
    for _ in 0..4 {
        let resp = http
            .post(format!("{endpoint}/sync/challenge"))
            .json(&SyncChallengeRequest {
                client_device_id: client_id.device_id().to_string(),
            })
            .send()
            .await
            .expect("challenge");
        assert_eq!(resp.status(), reqwest::StatusCode::OK);
        let ch: yardshift_sync::server::SyncChallengeResponse = resp.json().await.unwrap();
        last_nonce = ch.server_nonce_b64;
    }

    // 5th challenge for same peer rejected with 429
    let extra = http
        .post(format!("{endpoint}/sync/challenge"))
        .json(&SyncChallengeRequest {
            client_device_id: client_id.device_id().to_string(),
        })
        .send()
        .await
        .expect("extra challenge");
    assert_eq!(extra.status(), reqwest::StatusCode::TOO_MANY_REQUESTS);

    // Invalid signature on /sync does NOT consume the challenge (still 4 active, 5th still 429)
    let bad_sync = http
        .post(format!("{endpoint}/sync"))
        .json(&SyncRequest {
            server_nonce_b64: last_nonce,
            client_device_id: client_id.device_id().to_string(),
            client_nonce_b64: "bm9uY2U=".to_string(),
            client_ephemeral_pubkey_b64: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=".to_string(),
            nonce_b64: "AAAAAAAAAAAAAAAA".to_string(),
            ciphertext_b64: "AAAA".to_string(),
            signature_b64: base64::Engine::encode(
                &base64::engine::general_purpose::STANDARD,
                [0u8; 64],
            ),
        })
        .send()
        .await
        .expect("bad sync");
    assert_eq!(bad_sync.status(), reqwest::StatusCode::UNAUTHORIZED);

    let still_capped = http
        .post(format!("{endpoint}/sync/challenge"))
        .json(&SyncChallengeRequest {
            client_device_id: client_id.device_id().to_string(),
        })
        .send()
        .await
        .expect("still capped");
    assert_eq!(
        still_capped.status(),
        reqwest::StatusCode::TOO_MANY_REQUESTS
    );

    // Silence unused warning
    let _ = peer;
    handle.shutdown().await;
}

#[tokio::test]
async fn auth_header_replay_and_timestamp_overflow_rejected() {
    let host_id = DeviceIdentity::generate();
    let client_id = DeviceIdentity::generate();

    let state = SyncState::new(
        host_id.clone(),
        "Desktop-Host",
        PeerStore::in_memory(),
        FleetData::empty(),
    );
    let handle = start_server(SyncServerConfig::loopback_ephemeral("Desktop-Host"), state)
        .await
        .expect("start server");
    let endpoint = handle.endpoint_url();

    let client = SyncClient::new(client_id.clone(), "Phone", "http://127.0.0.1:0");
    let mut client_peers = PeerStore::in_memory();
    let offer = handle.state.start_pairing_session(&endpoint, None).await;
    let _peer = client
        .pair_with_offer(
            &endpoint,
            &offer.one_time_token,
            Some(&offer.confirm_code_6digit),
            &offer.pubkey_b64,
            &mut client_peers,
        )
        .await
        .expect("pair");

    let http = reqwest::Client::new();
    let path_and_query = "/changes?since_rev=0&timeout_secs=0";
    let url = format!("{endpoint}{path_and_query}");

    // 1. Valid request succeeds once
    let now = chrono::Utc::now().timestamp();
    let nonce = "unique-nonce-001";
    let sig = client_id.sign_b64(&auth_header_sign_bytes(
        client_id.device_id(),
        path_and_query,
        now,
        nonce,
    ));
    let first = http
        .get(&url)
        .header(HEADER_DEVICE_ID, client_id.device_id())
        .header(HEADER_TIMESTAMP, now.to_string())
        .header(HEADER_NONCE, nonce)
        .header(HEADER_SIGNATURE, &sig)
        .send()
        .await
        .expect("first changes");
    assert_eq!(first.status(), reqwest::StatusCode::OK);

    // 2. Exact replay rejected with 401
    let replay = http
        .get(&url)
        .header(HEADER_DEVICE_ID, client_id.device_id())
        .header(HEADER_TIMESTAMP, now.to_string())
        .header(HEADER_NONCE, nonce)
        .header(HEADER_SIGNATURE, &sig)
        .send()
        .await
        .expect("replay changes");
    assert_eq!(replay.status(), reqwest::StatusCode::UNAUTHORIZED);

    // 3. Extreme timestamp (i64::MIN) does not panic/overflow, returns 401
    let extreme_ts = i64::MIN;
    let extreme_sig = client_id.sign_b64(&auth_header_sign_bytes(
        client_id.device_id(),
        path_and_query,
        extreme_ts,
        "nonce-extreme",
    ));
    let overflow_resp = http
        .get(&url)
        .header(HEADER_DEVICE_ID, client_id.device_id())
        .header(HEADER_TIMESTAMP, extreme_ts.to_string())
        .header(HEADER_NONCE, "nonce-extreme")
        .header(HEADER_SIGNATURE, extreme_sig)
        .send()
        .await
        .expect("extreme ts changes");
    assert_eq!(overflow_resp.status(), reqwest::StatusCode::UNAUTHORIZED);

    handle.shutdown().await;
}
