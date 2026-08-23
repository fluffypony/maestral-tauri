use crate::rpc;
use serde::Serialize;
use serde_json::json;
use std::collections::HashSet;
use std::path::{Component, Path, PathBuf};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_shell::{ShellExt, process::CommandEvent};
use tokio::sync::Mutex;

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

fn packaged_cryptomator_launcher(app: &AppHandle) -> Result<Option<PathBuf>, String> {
    let Some(relative) = option_env!("MAESTRAL_CRYPTOMATOR_LAUNCHER") else {
        return Ok(None);
    };
    let relative = Path::new(relative);
    if !is_safe_resource_path(relative) {
        return Err("The packaged Cryptomator launcher path is invalid".to_owned());
    }
    let resource_root = app
        .path()
        .resource_dir()
        .map_err(|error| format!("Could not locate application resources: {error}"))?
        .canonicalize()
        .map_err(|error| format!("Could not resolve application resources: {error}"))?;
    let launcher = resource_root
        .join(relative)
        .canonicalize()
        .map_err(|error| format!("Could not locate the Cryptomator sidecar: {error}"))?;
    if !launcher.starts_with(&resource_root) || !launcher.is_file() {
        return Err("The packaged Cryptomator launcher is unsafe".to_owned());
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
    use super::is_safe_resource_path;
    use std::path::Path;

    #[test]
    fn cryptomator_launcher_must_stay_below_resources() {
        assert!(is_safe_resource_path(Path::new(
            "cryptomator/runtime/bin/maestral-cryptomator-sidecar"
        )));
        assert!(!is_safe_resource_path(Path::new("../outside")));
        assert!(!is_safe_resource_path(Path::new("/tmp/launcher")));
    }
}
