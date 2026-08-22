use crate::rpc;
use serde::Serialize;
use serde_json::json;
use std::collections::HashSet;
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

    let command = app
        .shell()
        .sidecar("maestral-ng")
        .map_err(|error| format!("Could not prepare the Maestral daemon: {error}"))?
        .args([
            "start",
            "--foreground",
            "--config-name",
            config_name.as_str(),
        ]);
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
