use chrono::Utc;
use std::{fs, path::PathBuf, time::Duration};
use tokio::{sync::oneshot, task::JoinHandle};
use yardshift_core::{AssignmentRow, DaySchedule, FleetData};
use yardshift_sync::{
    team::{Commit, CreateWorkspace, IdentityInput, JoinWorkspace, Role, TeamClient},
    team_service::{new_mutation_id, TeamService},
};

const SETUP: &str = "fictional-ci-setup-only-402ab81036c34d57";

struct Scratch(PathBuf);
impl Scratch {
    fn new() -> Self {
        Self(std::env::temp_dir().join(format!("yardshift-ci-{}", new_mutation_id())))
    }
}
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

type TestServer = (TeamClient, oneshot::Sender<()>, JoinHandle<()>);

async fn start(path: PathBuf, setup: Option<&str>) -> TestServer {
    let service = TeamService::open(path, setup).expect("open fixture service");
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let client = TeamClient::new(&format!("http://{}", listener.local_addr().unwrap())).unwrap();
    let (stop, shutdown) = oneshot::channel();
    let task = tokio::spawn(async move {
        axum::serve(listener, service.router())
            .with_graceful_shutdown(async {
                let _ = shutdown.await;
            })
            .await
            .unwrap();
    });
    (client, stop, task)
}

async fn stop_server((client, stop, server): TestServer) {
    drop(client);
    stop.send(()).unwrap();
    tokio::time::timeout(Duration::from_secs(5), server)
        .await
        .expect("drain fixture server connections")
        .unwrap();
}

fn device(name: &str, device: &str) -> IdentityInput {
    IdentityInput {
        name: name.into(),
        device: device.into(),
    }
}

#[tokio::test]
async fn two_device_shift_handoff_safe_viewer_stale_draft_and_restart() {
    let scratch = Scratch::new();
    let path = scratch.0.join("workspace.json");
    let fixture = start(path.clone(), Some(SETUP)).await;
    let client = &fixture.0;

    let mut fictional = FleetData::empty();
    fictional.settings.ntfy_enabled = true;
    fictional.settings.ntfy_topic = "never-copy-this-device-topic".into();
    let init = CreateWorkspace {
        workspace: "Fixture dispatch".into(),
        identity: device("Fixture owner", "Laptop"),
        initial: Some(fictional),
        retention_days: 365,
    };
    assert_eq!(
        client.create("incorrect", &init).await.unwrap_err().status,
        Some(401)
    );
    let owner = client.create(SETUP, &init).await.unwrap();
    assert_eq!(owner.snapshot.data.settings.retention_days, 365);
    assert!(!owner.snapshot.data.settings.ntfy_enabled);
    assert!(owner.snapshot.data.settings.ntfy_topic.is_empty());
    assert_eq!(
        client.create(SETUP, &init).await.unwrap_err().status,
        Some(409)
    );
    assert_eq!(
        client
            .invite(&owner.token, Role::Owner)
            .await
            .unwrap_err()
            .status,
        Some(403)
    );

    let invite = client.invite(&owner.token, Role::Dispatcher).await.unwrap();
    let phone = client
        .join(
            &invite.token,
            &JoinWorkspace {
                identity: device("Fixture dispatcher", "Phone"),
            },
        )
        .await
        .unwrap();
    assert_eq!(phone.snapshot.revision, owner.snapshot.revision);
    assert_eq!(
        client
            .join(
                &invite.token,
                &JoinWorkspace {
                    identity: device("Not enrolled", "Other")
                }
            )
            .await
            .unwrap_err()
            .status,
        Some(401)
    );

    let viewer_invite = client.invite(&owner.token, Role::Viewer).await.unwrap();
    let manager = client
        .join(
            &viewer_invite.token,
            &JoinWorkspace {
                identity: device("Fixture viewer", "Management tablet"),
            },
        )
        .await
        .unwrap();
    let fresh = client.revision(&phone.token).await.unwrap();
    let unchanged = client.revision(&phone.token).await.unwrap();
    assert_eq!(fresh.revision, unchanged.revision);
    assert_eq!(fresh.updated_at, unchanged.updated_at);
    let before = client.snapshot(&phone.token).await.unwrap();
    let stale = Commit {
        base_revision: before.revision,
        mutation_id: new_mutation_id(),
        data: before.data.clone(),
    };

    let mut next = before.data;
    let day = Utc::now().format("%Y-%m-%d").to_string();
    next.days.insert(
        day.clone(),
        DaySchedule {
            rows: vec![AssignmentRow {
                name: "Fictional Operator".into(),
                truck: "DEMO-101".into(),
                route: "Solo 2".into(),
                ..Default::default()
            }],
            updated_rev: 1,
            updated_at: String::new(),
        },
    );
    let mutation = Commit {
        base_revision: before.revision,
        mutation_id: new_mutation_id(),
        data: next,
    };
    assert_eq!(
        client
            .commit(&manager.token, &mutation)
            .await
            .unwrap_err()
            .status,
        Some(403)
    );
    assert_eq!(
        client.members(&manager.token).await.unwrap_err().status,
        Some(403)
    );
    assert_eq!(
        client
            .invite(&manager.token, Role::Dispatcher)
            .await
            .unwrap_err()
            .status,
        Some(403)
    );

    let published = client.commit(&phone.token, &mutation).await.unwrap();
    assert_eq!(published.revision, stale.base_revision + 1);
    assert_eq!(
        client.snapshot(&manager.token).await.unwrap().data.days[&day].rows[0].truck,
        "DEMO-101"
    );
    assert_eq!(
        client.snapshot(&owner.token).await.unwrap().revision,
        published.revision
    );
    assert_eq!(
        client
            .commit(&owner.token, &stale)
            .await
            .unwrap_err()
            .status,
        Some(409)
    );
    assert_eq!(
        client
            .commit(&phone.token, &mutation)
            .await
            .unwrap()
            .revision,
        published.revision
    );
    let mut unauthorized_rules = published.data.clone();
    unauthorized_rules.settings.retention_days = 7;
    let rules = Commit {
        base_revision: published.revision,
        mutation_id: new_mutation_id(),
        data: unauthorized_rules,
    };
    assert_eq!(
        client
            .commit(&phone.token, &rules)
            .await
            .unwrap_err()
            .status,
        Some(403)
    );
    let log = client.audit(&manager.token).await.unwrap();
    assert_eq!(log[0].name, "Fixture dispatcher");
    assert_eq!(log[0].device, "Phone");
    assert_eq!(log[0].revision, published.revision);
    assert!(!log[0].timestamp.is_empty());

    assert!(client
        .revoke(&owner.token, &manager.member.id)
        .await
        .unwrap());
    assert_eq!(
        client.snapshot(&manager.token).await.unwrap_err().status,
        Some(401)
    );
    assert_eq!(
        client.revision(&manager.token).await.unwrap_err().status,
        Some(401)
    );
    let raw = fs::read_to_string(&path).unwrap();
    for secret in [
        owner.token.as_str(),
        phone.token.as_str(),
        manager.token.as_str(),
        invite.token.as_str(),
        viewer_invite.token.as_str(),
        SETUP,
        "never-copy-this-device-topic",
    ] {
        assert!(!raw.contains(secret));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }

    stop_server(fixture).await;
    let restarted = start(path, None).await;
    let reopened = &restarted.0;
    assert_eq!(
        reopened.snapshot(&phone.token).await.unwrap().revision,
        published.revision
    );
    assert_eq!(
        reopened.snapshot(&manager.token).await.unwrap_err().status,
        Some(401)
    );
    assert!(reopened
        .audit(&owner.token)
        .await
        .unwrap()
        .iter()
        .any(|entry| entry.revision == published.revision));
    stop_server(restarted).await;
}

#[tokio::test]
async fn legacy_audit_entries_receive_persisted_stable_ids_on_open() {
    let scratch = Scratch::new();
    let path = scratch.0.join("workspace.json");
    let fixture = start(path.clone(), Some(SETUP)).await;
    let owner = fixture
        .0
        .create(
            SETUP,
            &CreateWorkspace {
                workspace: "Fixture audit migration".into(),
                identity: device("Fixture owner", "Laptop"),
                initial: Some(FleetData::empty()),
                retention_days: 365,
            },
        )
        .await
        .unwrap();
    stop_server(fixture).await;

    let mut stored: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    let entries = stored["audit"].as_array_mut().unwrap();
    assert!(!entries.is_empty());
    for entry in entries {
        entry.as_object_mut().unwrap().remove("id");
    }
    fs::write(&path, serde_json::to_vec(&stored).unwrap()).unwrap();

    let migrated_service = TeamService::open(path.clone(), None).expect("migrate legacy audit IDs");
    drop(migrated_service);
    let migrated: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    let entries = migrated["audit"].as_array().unwrap();
    let ids: std::collections::BTreeSet<_> = entries
        .iter()
        .map(|entry| entry["id"].as_str().expect("audit entry ID").to_owned())
        .collect();
    assert_eq!(
        ids.len(),
        entries.len(),
        "migrated audit IDs must be unique"
    );
    assert!(
        ids.iter().all(|id| id.len() == 24),
        "IDs must be stable opaque tokens"
    );

    let _reopened = TeamService::open(path.clone(), None).expect("reopen migrated workspace");
    let persisted_again: serde_json::Value =
        serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert_eq!(
        persisted_again["audit"], migrated["audit"],
        "opening again must preserve the migrated IDs"
    );
    let _ = owner;
}
