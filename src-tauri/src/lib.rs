pub mod commands;
pub mod state;
pub mod updater;

use tauri::Manager;
use yardshift_sync::server::start_server;
use yardshift_sync::{SyncServerConfig, SyncState, DEFAULT_SYNC_PORT};

use crate::state::{default_device_name, AppState};

/// Best-effort detection of the LAN IPv4 address used for outbound traffic.
/// No packets are sent; connecting a UDP socket only selects a route.
fn detect_lan_ip() -> Option<std::net::IpAddr> {
    let socket = std::net::UdpSocket::bind("0.0.0.0:0").ok()?;
    socket.connect("1.1.1.1:80").ok()?;
    let ip = socket.local_addr().ok()?.ip();
    match ip {
        std::net::IpAddr::V4(v4) if !v4.is_loopback() && !v4.is_unspecified() => Some(ip),
        _ => None,
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mut builder = tauri::Builder::default();

    builder = builder.plugin(tauri_plugin_clipboard_manager::init());

    #[cfg(target_os = "android")]
    {
        builder = builder.plugin(tauri_plugin_yardshift_android::init());
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
    }

    builder
        .setup(|app| {
            let base_dir = app
                .path()
                .app_data_dir()
                .map_err(|e| std::io::Error::other(format!("app_data_dir unavailable: {e}")))?;
            let data_dir = base_dir.join("yardshift");
            let device_name = default_device_name();

            let app_state = AppState::new_in_dir(data_dir, device_name.clone())
                .map_err(std::io::Error::other)?;

            let (identity, peers, initial_data) = {
                let inner = app_state.lock_inner().map_err(std::io::Error::other)?;
                (
                    inner.identity.clone(),
                    inner.peers.clone(),
                    inner.data.clone(),
                )
            };

            let app_handle = app.handle().clone();
            app.manage(app_state);

            tauri::async_runtime::spawn(async move {
                let sync_state = SyncState::new(identity, device_name.clone(), peers, initial_data);
                let primary_cfg = SyncServerConfig::new(DEFAULT_SYNC_PORT, device_name.clone());
                let server_res = match start_server(primary_cfg, sync_state.clone()).await {
                    Ok(handle) => Ok(handle),
                    Err(_) => {
                        let fallback_cfg = SyncServerConfig::loopback_ephemeral(device_name);
                        start_server(fallback_cfg, sync_state).await
                    }
                };

                let managed = app_handle.state::<AppState>();
                match server_res {
                    Ok(handle) => {
                        let port = handle.local_addr.port();
                        let endpoint_url = match detect_lan_ip() {
                            Some(ip) => format!("http://{ip}:{port}"),
                            None => format!("http://127.0.0.1:{port}"),
                        };
                        if let Ok(mut meta) = managed.lock_sync_meta() {
                            meta.running = true;
                            meta.local_port = Some(port);
                            meta.endpoint_url = endpoint_url;
                            meta.last_error = None;
                        }
                        *managed.sync_server.lock().await = Some(handle);
                    }
                    Err(err) => {
                        if let Ok(mut meta) = managed.lock_sync_meta() {
                            meta.running = false;
                            meta.last_error = Some(format!("Sync server failed to start: {err}"));
                        }
                    }
                }
            });

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::load_state,
            commands::get_day_view,
            commands::save_settings,
            commands::add_assignment_row,
            commands::update_assignment_row,
            commands::delete_assignment_row,
            commands::swap_or_replace,
            commands::spare_choices,
            commands::auto_assign,
            commands::parse_and_apply_sheet,
            commands::import_issues,
            commands::upsert_truck,
            commands::bulk_add_trucks,
            commands::bulk_set_truck_status,
            commands::delete_truck,
            commands::copy_trucks,
            commands::copy_spares,
            commands::reorder_assignment_row,
            commands::write_clipboard_text,
            commands::undo,
            commands::list_backups,
            commands::restore_backup,
            commands::import_legacy_v05,
            commands::sync_start_pairing,
            commands::sync_pair_with_offer,
            commands::sync_now,
            commands::sync_status,
            commands::sync_list_peers,
            commands::sync_unpair,
            commands::check_for_updates,
            commands::install_update,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
