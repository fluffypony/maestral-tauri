mod file_actions;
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
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
        file_actions::handle_second_instance(app, &args);
    }));

    builder
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(
            tauri_plugin_autostart::Builder::new()
                .app_name("Maestral")
                .build(),
        )
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_process::init())
        .plugin(updater.build())
        .manage(file_actions::FileActionActivationQueue::default())
        .manage(file_actions::FileActionBroker::default())
        .manage(sidecar::SidecarState::default())
        .manage(tray::TrayState::default())
        .setup(|app| {
            tray::setup(app)?;
            migrations::remove_stale_launch_agents(app.handle());
            let args: Vec<_> = std::env::args().collect();
            file_actions::start_activation_worker(app.handle(), &args)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .invoke_handler(tauri::generate_handler![
            file_actions::register_file_action_root,
            file_actions::unregister_file_action_root,
            file_actions::take_file_actions,
            file_actions::show_main_window,
            rpc::daemon_call,
            sidecar::ensure_daemon,
            sidecar::shutdown_daemon_for_update,
            tray::set_tray_icon_theme,
            tray::update_tray,
        ])
        .run(tauri::generate_context!())
        .expect("Maestral could not start");
}
