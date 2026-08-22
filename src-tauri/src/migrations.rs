#[cfg(target_os = "macos")]
pub fn remove_stale_launch_agents(app: &tauri::AppHandle) {
    use std::fs;
    use tauri::Manager;

    let Ok(state_dir) = app.path().app_data_dir() else {
        return;
    };
    let marker = state_dir.join("removed-legacy-launch-agents-v1");
    if marker.exists() {
        return;
    }

    let Some(home) = std::env::var_os("HOME") else {
        return;
    };
    let launch_agents = std::path::PathBuf::from(home).join("Library/LaunchAgents");
    if let Ok(entries) = fs::read_dir(launch_agents) {
        for entry in entries.flatten() {
            let name = entry.file_name();
            let Some(name) = name.to_str() else {
                continue;
            };
            if name.starts_with("com.samschott.maestral-daemon.") && name.ends_with(".plist") {
                let _ = fs::remove_file(entry.path());
            }
        }
    }

    if fs::create_dir_all(&state_dir).is_ok() {
        let _ = fs::write(marker, b"Legacy launch agents removed.\n");
    }
}

#[cfg(not(target_os = "macos"))]
pub fn remove_stale_launch_agents(_app: &tauri::AppHandle) {}
