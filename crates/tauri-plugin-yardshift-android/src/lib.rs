#![cfg(target_os = "android")]

use std::path::Path;

use serde::{Deserialize, Serialize};
use tauri::plugin::{Builder, PluginHandle, TauriPlugin};
use tauri::{Manager, Runtime};

const PLUGIN_IDENTIFIER: &str = "space.vortexmc.yardshift.android";

#[derive(Serialize)]
struct InstallApkArgs {
    path: String,
}

#[derive(Deserialize)]
struct InstallApkResponse {
    started: bool,
}

pub struct YardShiftAndroid<R: Runtime>(PluginHandle<R>);

impl<R: Runtime> YardShiftAndroid<R> {
    /// Launches the system package installer for a verified APK in the app cache.
    /// Returns `false` when the user must first allow installs from this app.
    pub fn install_apk(&self, path: &Path) -> Result<bool, String> {
        let args = InstallApkArgs {
            path: path.to_string_lossy().into_owned(),
        };
        self.0
            .run_mobile_plugin::<InstallApkResponse>("installApk", args)
            .map(|r| r.started)
            .map_err(|e| e.to_string())
    }
}

pub trait YardShiftAndroidExt<R: Runtime> {
    fn yardshift_android(&self) -> &YardShiftAndroid<R>;
}

impl<R: Runtime, T: Manager<R>> YardShiftAndroidExt<R> for T {
    fn yardshift_android(&self) -> &YardShiftAndroid<R> {
        self.state::<YardShiftAndroid<R>>().inner()
    }
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("yardshift-android")
        .setup(|app, api| {
            let handle =
                api.register_android_plugin(PLUGIN_IDENTIFIER, "YardShiftAndroidPlugin")?;
            app.manage(YardShiftAndroid(handle));
            Ok(())
        })
        .build()
}
