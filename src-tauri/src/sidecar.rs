use crate::rpc;
use serde::Serialize;
use serde_json::json;
use std::collections::HashSet;
use std::path::{Component, Path, PathBuf};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_shell::{ShellExt, process::CommandEvent};
use tokio::sync::Mutex;
use tokio::time::{sleep, timeout};

const DAEMON_UPDATE_SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(10);
const DAEMON_UPDATE_POLL_INTERVAL: Duration = Duration::from_millis(50);

#[derive(Default)]
pub struct SidecarState {
    starting: Mutex<HashSet<String>>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DaemonLaunchState {
    AlreadyRunning,
    Started,
    Starting,
}

#[tauri::command]
pub async fn ensure_daemon(
    app: AppHandle,
    state: State<'_, SidecarState>,
    config_name: String,
) -> Result<DaemonLaunchState, String> {
    rpc::validate_config_name(&config_name).map_err(|error| error.to_string())?;

    match rpc::call(&config_name, "rpc.handshake", None).await {
        Ok(_) => return Ok(DaemonLaunchState::AlreadyRunning),
        Err(error) if !error.is_connection_error() => return Err(error.to_string()),
        Err(_) => {}
    }

    let mut starting = state.starting.lock().await;
    if starting.contains(&config_name) {
        return Ok(DaemonLaunchState::Starting);
    }

    let mut command = app
        .shell()
        .sidecar("maestral-ng")
        .map_err(|error| format!("Could not prepare the Maestral daemon: {error}"))?
        .args([
            "start",
            "--foreground",
            "--config-name",
            config_name.as_str(),
        ]);
    if let Some(launcher) = packaged_cryptomator_launcher(&app)? {
        command = command.env("MAESTRAL_CRYPTOMATOR_SIDECAR", launcher);
    }
    if let Some(adapter) = packaged_smart_sync_adapter()? {
        command = command.env("MAESTRAL_SMART_SYNC_ADAPTER", adapter);
    }
    let (mut events, _child) = command
        .spawn()
        .map_err(|error| format!("Could not start the Maestral daemon: {error}"))?;

    starting.insert(config_name.clone());
    drop(starting);

    let app_handle = app.clone();
    tauri::async_runtime::spawn(async move {
        while let Some(event) = events.recv().await {
            if let CommandEvent::Terminated(payload) = event {
                app_handle
                    .state::<SidecarState>()
                    .starting
                    .lock()
                    .await
                    .remove(&config_name);
                let _ = app_handle.emit(
                    "daemon-sidecar-exit",
                    json!({ "config_name": config_name, "code": payload.code }),
                );
                break;
            }
        }
    });

    Ok(DaemonLaunchState::Started)
}

#[tauri::command]
pub async fn shutdown_daemon_for_update(config_name: String) -> Result<(), String> {
    rpc::validate_config_name(&config_name).map_err(|error| error.to_string())?;

    match rpc::call(&config_name, "shutdown_daemon", None).await {
        Ok(_) => {}
        Err(error) if error.is_connection_error() => {}
        Err(error) => return Err(error.to_string()),
    }

    timeout(DAEMON_UPDATE_SHUTDOWN_TIMEOUT, async {
        loop {
            match rpc::call(&config_name, "rpc.handshake", None).await {
                Err(error) if error.is_connection_error() => return Ok(()),
                Err(error) => return Err(error.to_string()),
                Ok(_) => sleep(DAEMON_UPDATE_POLL_INTERVAL).await,
            }
        }
    })
    .await
    .map_err(|_| "The Maestral daemon did not stop for the update".to_owned())?
}

fn packaged_cryptomator_launcher(app: &AppHandle) -> Result<Option<PathBuf>, String> {
    let Some(relative) = option_env!("MAESTRAL_CRYPTOMATOR_LAUNCHER") else {
        return Ok(None);
    };
    packaged_resource_file(app, relative, "Cryptomator sidecar")
}

fn packaged_smart_sync_adapter() -> Result<Option<PathBuf>, String> {
    if smart_sync_is_disabled_by_package(Path::new("/.flatpak-info")) {
        return Ok(None);
    }
    let Some(relative) = option_env!("MAESTRAL_SMART_SYNC_ADAPTER") else {
        return Ok(None);
    };
    let executable_root = std::env::current_exe()
        .map_err(|error| format!("Could not locate the application executable: {error}"))?
        .parent()
        .map(Path::to_path_buf)
        .ok_or_else(|| "The application executable has no parent directory".to_owned())?;
    packaged_file_below(executable_root, relative, "Smart Sync adapter")
}

fn smart_sync_is_disabled_by_package(flatpak_marker: &Path) -> bool {
    flatpak_marker.is_file()
}

fn packaged_resource_file(
    app: &AppHandle,
    relative: &str,
    description: &str,
) -> Result<Option<PathBuf>, String> {
    let resource_root = app
        .path()
        .resource_dir()
        .map_err(|error| format!("Could not locate application resources: {error}"))?;
    packaged_file_below(resource_root, relative, description)
}

fn packaged_file_below(
    root: PathBuf,
    relative: &str,
    description: &str,
) -> Result<Option<PathBuf>, String> {
    let relative = Path::new(relative);
    if !is_safe_resource_path(relative) {
        return Err(format!("The packaged {description} path is invalid"));
    }
    let resource_root = root
        .canonicalize()
        .map_err(|error| format!("Could not resolve the application path: {error}"))?;
    let launcher = resource_root
        .join(relative)
        .canonicalize()
        .map_err(|error| format!("Could not locate the {description}: {error}"))?;
    if !launcher.starts_with(&resource_root) || !launcher.is_file() {
        return Err(format!("The packaged {description} is unsafe"));
    }
    Ok(Some(launcher))
}

fn is_safe_resource_path(path: &Path) -> bool {
    !path.is_absolute()
        && path
            .components()
            .all(|component| matches!(component, Component::Normal(_)))
}

#[cfg(test)]
mod tests {
    use super::{is_safe_resource_path, smart_sync_is_disabled_by_package};
    use std::path::Path;

    #[test]
    fn packaged_files_must_stay_below_their_base_directory() {
        assert!(is_safe_resource_path(Path::new(
            "cryptomator/runtime/bin/maestral-cryptomator-sidecar"
        )));
        assert!(is_safe_resource_path(Path::new(
            "maestral-smart-sync-macos"
        )));
        assert!(!is_safe_resource_path(Path::new("../outside")));
        assert!(!is_safe_resource_path(Path::new("/tmp/launcher")));
    }

    #[test]
    fn flatpak_packages_disable_smart_sync() {
        let temp = tempfile::tempdir().unwrap();
        let marker = temp.path().join(".flatpak-info");

        assert!(!smart_sync_is_disabled_by_package(&marker));
        std::fs::write(&marker, "[Application]\n").unwrap();
        assert!(smart_sync_is_disabled_by_package(&marker));
    }
}
