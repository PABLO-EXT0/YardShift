pub mod commands;
pub mod ntfy;
pub mod state;
pub mod team;
pub mod updater;

use tauri::{Emitter, Manager};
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

fn is_tailscale_ipv4(ip: std::net::Ipv4Addr) -> bool {
    let o = ip.octets();
    o[0] == 100 && (64..=127).contains(&o[1])
}

fn is_virtual_or_vpn_iface(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    if lower == "lo" {
        return true;
    }
    if lower.starts_with("docker")
        || lower.starts_with("virbr")
        || lower.starts_with("br-")
        || lower.starts_with("veth")
        || lower.starts_with("podman")
        || lower.starts_with("underpass")
        || lower.starts_with("kube")
        || lower.starts_with("cni")
        || lower.starts_with("mullvad")
    {
        return true;
    }
    if lower.starts_with("wg") && lower.contains("mullvad") {
        return true;
    }
    if lower.starts_with("tun") && !lower.starts_with("tailscale") {
        return true;
    }
    false
}

/// Classify network interfaces into prioritized reachable sync endpoint URLs.
/// Physical private LAN IPv4 addresses come first, followed by Tailscale IPv4s,
/// deduplicated and capped at 3 URLs. Virtual/VPN-exit interfaces are excluded.
pub fn classify_interfaces(
    ifaces: &[(String, std::net::Ipv4Addr)],
    port: u16,
) -> (Vec<String>, Option<String>) {
    let mut lan_ips: Vec<std::net::Ipv4Addr> = Vec::new();
    let mut tailscale_ips: Vec<std::net::Ipv4Addr> = Vec::new();

    for (name, ip) in ifaces {
        if ip.is_loopback() || ip.is_link_local() || ip.is_unspecified() {
            continue;
        }
        if is_virtual_or_vpn_iface(name) {
            continue;
        }
        let lower = name.to_ascii_lowercase();
        if (lower.starts_with("tailscale") || lower.starts_with("utun")) && is_tailscale_ipv4(*ip) {
            if !tailscale_ips.contains(ip) {
                tailscale_ips.push(*ip);
            }
        } else if ip.is_private() && !lan_ips.contains(ip) {
            lan_ips.push(*ip);
        }
    }

    let tailscale_ip = tailscale_ips.first().map(|ip| ip.to_string());

    let mut urls: Vec<String> = Vec::new();
    for ip in lan_ips.into_iter().chain(tailscale_ips) {
        let url = format!("http://{ip}:{port}");
        if !urls.contains(&url) {
            urls.push(url);
            if urls.len() >= 3 {
                break;
            }
        }
    }

    (urls, tailscale_ip)
}

/// Dynamically detect reachable sync endpoints for the given port.
/// Returns `(primary_url, tailscale_ip_opt, alt_urls)`.
pub fn detect_reachable_endpoints(port: u16) -> (String, Option<String>, Vec<String>) {
    let ifaces: Vec<(String, std::net::Ipv4Addr)> = if_addrs::get_if_addrs()
        .unwrap_or_default()
        .into_iter()
        .filter_map(|iface| match iface.addr {
            if_addrs::IfAddr::V4(v4) => Some((iface.name, v4.ip)),
            if_addrs::IfAddr::V6(_) => None,
        })
        .collect();

    let (urls, tailscale_ip) = classify_interfaces(&ifaces, port);
    if let Some((primary, rest)) = urls.split_first() {
        return (primary.clone(), tailscale_ip, rest.to_vec());
    }

    let fallback = match detect_lan_ip() {
        Some(ip) => format!("http://{ip}:{port}"),
        None => format!("http://127.0.0.1:{port}"),
    };
    (fallback, None, Vec::new())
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
                    if inner.team.is_some() {
                        if app_state.data_path.exists() {
                            yardshift_core::load_fleet_data(&app_state.data_path).map_err(std::io::Error::other)?
                        } else {
                            yardshift_core::FleetData::empty()
                        }
                    } else {
                        inner.data.clone()
                    },
                )
            };

            let app_handle = app.handle().clone();
            app.manage(app_state);
            team::start_sync_loop(app.handle().clone());

            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            {
                ntfy::spawn_arrival_watcher(app.handle().clone());
            }

            tauri::async_runtime::spawn(async move {
                let sync_state = SyncState::new(identity, device_name.clone(), peers, initial_data);
                let primary_cfg = SyncServerConfig::new(DEFAULT_SYNC_PORT, device_name.clone());
                let server_res = match start_server(primary_cfg, sync_state.clone()).await {
                    Ok(handle) => Ok(handle),
                    Err(_) => {
                        let any_cfg = SyncServerConfig::any_ephemeral(device_name.clone());
                        match start_server(any_cfg, sync_state.clone()).await {
                            Ok(handle) => Ok(handle),
                            Err(_) => {
                                let fallback_cfg =
                                    SyncServerConfig::loopback_ephemeral(device_name);
                                start_server(fallback_cfg, sync_state).await
                            }
                        }
                    }
                };

                let managed = app_handle.state::<AppState>();
                match server_res {
                    Ok(handle) => {
                        let port = handle.local_addr.port();
                        let (endpoint_url, tailscale_ip, _alt_urls) =
                            detect_reachable_endpoints(port);
                        if let Ok(mut meta) = managed.lock_sync_meta() {
                            meta.running = true;
                            meta.local_port = Some(port);
                            meta.endpoint_url = endpoint_url;
                            meta.tailscale_ip = tailscale_ip;
                            meta.last_error = None;
                        }
                        let mut peers_rx = handle.state.subscribe_peers();
                        let mut rev_rx = handle.state.subscribe_revision();
                        let server_state = handle.state.clone();
                        *managed.sync_server.lock().await = Some(handle);

                        let peers_app = app_handle.clone();
                        let peers_state = server_state.clone();
                        tauri::async_runtime::spawn(async move {
                            while peers_rx.changed().await.is_ok() {
                                let latest = peers_state.peers.read().await.clone();
                                let m = peers_app.state::<AppState>();
                                if let Ok(mut inner) = m.lock_inner() {
                                    inner.peers = latest;
                                    let _ = inner.peers.save();
                                }
                                if let Ok(mut meta) = m.lock_sync_meta() {
                                    meta.last_error = None;
                                }
                                m.last_pushed_rev
                                    .store(0, std::sync::atomic::Ordering::Relaxed);
                                m.request_auto_sync();
                                let _ = peers_app.emit("yardshift:peers-changed", ());
                            }
                        });

                        let data_app = app_handle.clone();
                        tauri::async_runtime::spawn(async move {
                            while rev_rx.changed().await.is_ok() {
                                let latest = server_state.data.read().await.clone();
                                let m = data_app.state::<AppState>();
                                let changed = match m.lock_inner() {
                                    Ok(mut inner) => {
                                        if inner.team.is_none() && latest.revision > inner.data.revision {
                                            let mut data = latest;
                                            let _ = m.persist_data(&mut data);
                                            let rev = data.revision;
                                            inner.data = data;
                                            m.last_pushed_rev
                                                .store(rev, std::sync::atomic::Ordering::Relaxed);
                                            true
                                        } else {
                                            false
                                        }
                                    }
                                    Err(_) => false,
                                };
                                if changed {
                                    let _ = data_app.emit("yardshift:data-changed", ());
                                }
                            }
                        });

                        let auto_sync_app = app_handle.clone();
                        tauri::async_runtime::spawn(async move {
                            let notify = {
                                let m = auto_sync_app.state::<AppState>();
                                m.auto_sync_notify.clone()
                            };

                            // Run one quiet startup sync pass after 2s when peers are paired.
                            tokio::time::sleep(std::time::Duration::from_secs(2)).await;
                            {
                                let m = auto_sync_app.state::<AppState>();
                                let has_peers = m
                                    .lock_inner()
                                    .map(|inner| !inner.peers.list().is_empty())
                                    .unwrap_or(false);
                                if has_peers {
                                    if let Ok(resp) =
                                        crate::commands::sync_all_peers_internal(&m, None, 6).await
                                    {
                                        if resp.summaries.iter().any(|(_, s)| s.changed) {
                                            let _ =
                                                auto_sync_app.emit("yardshift:data-changed", ());
                                        }
                                    }
                                }
                            }

                            loop {
                                tokio::select! {
                                    _ = notify.notified() => {
                                        // Debounce rapid consecutive edits into one outbound sync.
                                        tokio::time::sleep(std::time::Duration::from_millis(1200)).await;
                                        let m = auto_sync_app.state::<AppState>();
                                        let (has_peers, current_rev) = m
                                            .lock_inner()
                                            .map(|inner| {
                                                (!inner.peers.list().is_empty(), inner.data.revision)
                                            })
                                            .unwrap_or((false, 0));
                                        if !has_peers {
                                            continue;
                                        }
                                        let last_pushed = m
                                            .last_pushed_rev
                                            .load(std::sync::atomic::Ordering::Relaxed);
                                        if current_rev <= last_pushed && last_pushed != 0 {
                                            continue;
                                        }
                                        if let Ok(resp) =
                                            crate::commands::sync_all_peers_internal(&m, None, 6)
                                                .await
                                        {
                                            if resp.summaries.iter().any(|(_, s)| s.changed) {
                                                let _ = auto_sync_app
                                                    .emit("yardshift:data-changed", ());
                                            }
                                        }
                                    }
                                    _ = tokio::time::sleep(std::time::Duration::from_secs(45)) => {
                                        let m = auto_sync_app.state::<AppState>();
                                        let has_peers = m
                                            .lock_inner()
                                            .map(|inner| !inner.peers.list().is_empty())
                                            .unwrap_or(false);
                                        if !has_peers {
                                            continue;
                                        }
                                        if let Ok(resp) =
                                            crate::commands::sync_all_peers_internal(&m, None, 6)
                                                .await
                                        {
                                            if resp.summaries.iter().any(|(_, s)| s.changed) {
                                                let _ = auto_sync_app
                                                    .emit("yardshift:data-changed", ());
                                            }
                                        }
                                    }
                                }
                            }
                        });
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
            commands::set_rows_alert_muted,
            commands::swap_or_replace,
            commands::spare_choices,
            commands::auto_assign,
            commands::parse_and_apply_sheet,
            commands::import_issues,
            commands::preview_import_issues,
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
            commands::test_ntfy_notification,
            team::team_status,
            team::team_create,
            team::team_join,
            team::team_refresh,
            team::team_members,
            team::team_history,
            team::team_invite,
            team::team_revoke,
            team::team_use_server,
            team::team_export_draft,
            team::team_leave,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod network_tests {
    use std::net::Ipv4Addr;

    use super::classify_interfaces;

    #[test]
    fn skips_virtual_and_mullvad_and_orders_lan_then_tailscale() {
        let ifaces = vec![
            ("lo".to_string(), Ipv4Addr::new(127, 0, 0, 1)),
            ("virbr0".to_string(), Ipv4Addr::new(192, 168, 122, 1)),
            ("docker0".to_string(), Ipv4Addr::new(172, 17, 0, 1)),
            ("underpass0".to_string(), Ipv4Addr::new(10, 88, 0, 1)),
            ("wg0-mullvad".to_string(), Ipv4Addr::new(10, 64, 0, 2)),
            ("tailscale0".to_string(), Ipv4Addr::new(100, 125, 208, 15)),
            ("enp8s0".to_string(), Ipv4Addr::new(192, 168, 100, 3)),
        ];

        let (urls, ts_ip) = classify_interfaces(&ifaces, 47931);
        assert_eq!(
            urls,
            vec![
                "http://192.168.100.3:47931".to_string(),
                "http://100.125.208.15:47931".to_string(),
            ]
        );
        assert_eq!(ts_ip, Some("100.125.208.15".to_string()));
    }
}
