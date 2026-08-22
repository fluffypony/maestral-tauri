mod migrations;
mod rpc;
mod sidecar;
mod tray;

use tauri::WindowEvent;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    let updater = tauri_plugin_updater::Builder::new();
    let updater = if let Some(pubkey) = option_env!("MAESTRAL_UPDATER_PUBLIC_KEY") {
        updater.pubkey(pubkey)
    } else {
        updater
    };

    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
        tray::show_main_window(app);
    }));

    builder
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(
            tauri_plugin_autostart::Builder::new()
                .app_name("Maestral")
                .build(),
        )
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_process::init())
        .plugin(updater.build())
        .manage(sidecar::SidecarState::default())
        .manage(tray::TrayState::default())
        .setup(|app| {
            tray::setup(app)?;
            migrations::remove_stale_launch_agents(app.handle());
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .invoke_handler(tauri::generate_handler![
            rpc::daemon_call,
            sidecar::ensure_daemon,
            tray::update_tray,
        ])
        .run(tauri::generate_context!())
        .expect("Maestral could not start");
}
