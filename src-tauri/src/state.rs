use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicU64;
use std::sync::{Arc, Mutex};

use chrono::Local;
use yardshift_core::{load_fleet_data, save_with_backup, FleetData};
use yardshift_sync::{
    DeviceIdentity, PairingSession, PeerStore, SyncServerHandle, DEFAULT_SYNC_PORT,
};

pub const MAX_UNDO_SNAPSHOTS: usize = 30;

pub struct InnerState {
    pub team: Option<crate::team::Session>,
    pub data: FleetData,
    pub undo_stack: Vec<FleetData>,
    pub identity: DeviceIdentity,
    pub peers: PeerStore,
    pub pairing: Option<PairingSession>,
}

#[derive(Debug, Clone, Default)]
pub struct SyncRuntimeMeta {
    pub running: bool,
    pub local_port: Option<u16>,
    pub endpoint_url: String,
    pub tailscale_ip: Option<String>,
    pub last_error: Option<String>,
    pub last_synced_at: Option<String>,
}

pub struct AppState {
    pub data_dir: PathBuf,
    pub data_path: PathBuf,
    pub identity_path: PathBuf,
    pub peers_path: PathBuf,
    pub team_path: PathBuf,
    pub team_gate: tokio::sync::Mutex<()>,
    pub team_notify: tokio::sync::Notify,
    pub device_name: String,
    pub inner: Mutex<InnerState>,
    pub sync_server: tokio::sync::Mutex<Option<SyncServerHandle>>,
    pub sync_meta: Mutex<SyncRuntimeMeta>,
    pub auto_sync_notify: Arc<tokio::sync::Notify>,
    pub last_pushed_rev: Arc<AtomicU64>,
}

impl AppState {
    pub fn new_in_dir(data_dir: PathBuf, device_name: String) -> Result<Self, String> {
        fs::create_dir_all(&data_dir).map_err(|e| format!("Failed to create data dir: {e}"))?;

        let data_path = data_dir.join("fleet.json");
        let identity_path = data_dir.join("device_identity.json");
        let peers_path = data_dir.join("paired_peers.json");

        let team_path = data_dir.join("private-team.json");
        let team = crate::team::Session::load(&team_path)?;
        let personal_data = if data_path.exists() {
            load_fleet_data(&data_path).map_err(|e| format!("Failed to load fleet.json: {e}"))?
        } else {
            FleetData::empty()
        };

        let identity = DeviceIdentity::load_or_create(&identity_path)
            .map_err(|e| format!("Failed to load device identity: {e}"))?;

        let peers = PeerStore::load(&peers_path)
            .map_err(|e| format!("Failed to load paired peers: {e}"))?;

        let sync_meta = SyncRuntimeMeta {
            running: false,
            local_port: None,
            endpoint_url: format!("http://127.0.0.1:{DEFAULT_SYNC_PORT}"),
            tailscale_ip: None,
            last_error: None,
            last_synced_at: None,
        };

        let initial_rev = personal_data.revision;
        let data = team
            .as_ref()
            .map(|session| session.data().clone())
            .unwrap_or(personal_data);
        Ok(Self {
            data_dir,
            data_path,
            identity_path,
            peers_path,
            team_path,
            team_gate: tokio::sync::Mutex::new(()),
            team_notify: tokio::sync::Notify::new(),
            device_name,
            inner: Mutex::new(InnerState {
                data,
                team,
                undo_stack: Vec::new(),
                identity,
                peers,
                pairing: None,
            }),
            sync_server: tokio::sync::Mutex::new(None),
            sync_meta: Mutex::new(sync_meta),
            auto_sync_notify: Arc::new(tokio::sync::Notify::new()),
            last_pushed_rev: Arc::new(AtomicU64::new(initial_rev)),
        })
    }

    pub fn push_undo(inner: &mut InnerState) {
        if inner.undo_stack.len() >= MAX_UNDO_SNAPSHOTS {
            inner.undo_stack.remove(0);
        }
        inner.undo_stack.push(inner.data.clone());
    }

    pub fn bump_revision(data: &mut FleetData, device_id: &str) {
        data.revision = data.revision.saturating_add(1);
        data.updated_by = device_id.to_string();
        data.updated_at = chrono::Utc::now().to_rfc3339();
    }

    pub fn persist_data(&self, data: &mut FleetData) -> Result<(), String> {
        let today = Local::now().date_naive();
        save_with_backup(&self.data_path, data, today)
            .map_err(|e| format!("Failed to save fleet data: {e}"))
    }

    /// Personal saves keep the original local file/backup behavior. Team saves
    /// queue an independent, durable snapshot and never touch fleet.json.
    pub fn persist_active(&self, inner: &mut InnerState) -> Result<(), String> {
        match inner.team.as_mut() {
            Some(team) => team.stage(&mut inner.data, &self.team_path),
            None => self.persist_data(&mut inner.data),
        }
    }

    pub fn is_team(&self) -> bool {
        self.lock_inner()
            .map(|inner| inner.team.is_some())
            .unwrap_or(true)
    }

    /// Saves a pre-operation backup snapshot of the current on-disk or in-memory dataset
    /// before applying a destructive/remote change (such as `sync_now`).
    pub fn backup_before_sync(&self, current: &FleetData) -> Result<(), String> {
        let mut snapshot = current.clone();
        self.persist_data(&mut snapshot)
    }

    pub fn request_auto_sync(&self) {
        self.auto_sync_notify.notify_one();
    }

    pub async fn sync_data_to_server(&self, latest: FleetData) {
        if self.is_team() {
            self.team_notify.notify_one();
            return;
        }
        self.sync_data_to_server_quiet(latest).await;
        self.request_auto_sync();
    }

    /// Updates the embedded sync server's in-memory dataset without triggering an
    /// outbound auto-sync notification (used when applying incoming remote merges
    /// so paired devices never ping-pong).
    pub async fn sync_data_to_server_quiet(&self, latest: FleetData) {
        let guard = self.sync_server.lock().await;
        if let Some(handle) = guard.as_ref() {
            handle.state.set_data(latest).await;
        }
    }

    pub async fn refresh_peers_from_server(&self) {
        let server_peers = {
            let guard = self.sync_server.lock().await;
            match guard.as_ref() {
                Some(handle) => Some(handle.state.peers.read().await.clone()),
                None => None,
            }
        };
        if let Some(latest) = server_peers {
            if let Ok(mut inner) = self.lock_inner() {
                inner.peers = latest;
            }
        }
    }

    pub async fn sync_peers_to_server(&self, latest: PeerStore) {
        let guard = self.sync_server.lock().await;
        if let Some(handle) = guard.as_ref() {
            *handle.state.peers.write().await = latest;
        }
    }

    pub async fn install_pairing_on_server(&self, session: PairingSession) {
        let guard = self.sync_server.lock().await;
        if let Some(handle) = guard.as_ref() {
            handle.state.install_pairing_session(session).await;
        }
    }

    pub fn lock_inner(&self) -> Result<std::sync::MutexGuard<'_, InnerState>, String> {
        self.inner
            .lock()
            .map_err(|_| "Application state lock poisoned".to_string())
    }

    pub fn lock_sync_meta(&self) -> Result<std::sync::MutexGuard<'_, SyncRuntimeMeta>, String> {
        self.sync_meta
            .lock()
            .map_err(|_| "Sync metadata lock poisoned".to_string())
    }
}

/// Returns the default legacy v0.5 `fleet.json` location (read-only check only).
pub fn default_legacy_v05_path() -> Option<PathBuf> {
    let home = std::env::var_os("HOME")?;
    Some(PathBuf::from(home).join(".local/share/yardshift/fleet.json"))
}

pub fn has_legacy_v05_file() -> bool {
    default_legacy_v05_path()
        .map(|p| is_readable_file(&p))
        .unwrap_or(false)
}

fn is_readable_file(path: &Path) -> bool {
    path.is_file() && fs::File::open(path).is_ok()
}

pub fn default_device_name() -> String {
    if let Ok(name) = std::env::var("HOSTNAME") {
        let trimmed = name.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    if let Ok(name) = std::env::var("COMPUTERNAME") {
        let trimmed = name.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    if cfg!(target_os = "android") {
        "YardShift Android".to_string()
    } else if cfg!(target_os = "windows") {
        "YardShift Windows".to_string()
    } else {
        "YardShift Desktop".to_string()
    }
}
