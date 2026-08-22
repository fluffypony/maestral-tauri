use serde::Deserialize;
use std::sync::Mutex;
use std::time::Duration;
use tauri::menu::{Menu, MenuBuilder, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{App, AppHandle, Emitter, Manager, Wry};
use tokio::time::timeout;

use crate::rpc;

pub struct TrayState {
    config_name: Mutex<String>,
}

impl Default for TrayState {
    fn default() -> Self {
        Self {
            config_name: Mutex::new("maestral".to_owned()),
        }
    }
}

impl TrayState {
    fn config_name(&self) -> String {
        self.config_name
            .lock()
            .map(|name| name.clone())
            .unwrap_or_else(|_| "maestral".to_owned())
    }

    fn set_config_name(&self, config_name: &str) -> Result<(), String> {
        *self
            .config_name
            .lock()
            .map_err(|_| "The tray state is not available".to_owned())? = config_name.to_owned();
        Ok(())
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrayUpdate {
    config_name: String,
    status: String,
    account: Option<String>,
    usage: Option<String>,
    recent_changes: Vec<String>,
    paused: bool,
    daemon_available: bool,
    can_open_folder: bool,
    notifications_snoozed: bool,
}

pub fn setup(app: &mut App) -> tauri::Result<()> {
    let update = TrayUpdate {
        config_name: "maestral".to_owned(),
        status: "Connecting…".to_owned(),
        account: None,
        usage: None,
        recent_changes: Vec::new(),
        paused: false,
        daemon_available: false,
        can_open_folder: false,
        notifications_snoozed: false,
    };
    let menu = build_menu(app.handle(), &update)?;
    let icon = app.default_window_icon().cloned();
    let mut tray = TrayIconBuilder::with_id("maestral")
        .tooltip("Maestral: Connecting…")
        .menu(&menu)
        .on_menu_event(handle_menu_event);

    if let Some(icon) = icon {
        tray = tray.icon(icon);
        #[cfg(target_os = "macos")]
        {
            tray = tray.icon_as_template(true);
        }
    }

    tray.build(app)?;
    Ok(())
}

fn build_menu(app: &AppHandle, update: &TrayUpdate) -> tauri::Result<Menu<Wry>> {
    let status = MenuItem::with_id(
        app,
        "status",
        clean_label(&update.status),
        false,
        None::<&str>,
    )?;
    let open_app = MenuItem::with_id(app, "show", "Open Maestral", true, None::<&str>)?;
    let open_folder = MenuItem::with_id(
        app,
        "open-folder",
        "Open Dropbox folder",
        update.can_open_folder,
        None::<&str>,
    )?;
    let toggle_sync = MenuItem::with_id(
        app,
        "toggle-sync",
        if update.paused {
            "Resume sync"
        } else {
            "Pause sync"
        },
        update.daemon_available,
        None::<&str>,
    )?;
    let snooze = MenuItem::with_id(
        app,
        "snooze-notifications",
        "Snooze notifications for 30 minutes",
        update.daemon_available && !update.notifications_snoozed,
        None::<&str>,
    )?;
    let resume_notifications = MenuItem::with_id(
        app,
        "resume-notifications",
        "Resume notifications",
        update.daemon_available && update.notifications_snoozed,
        None::<&str>,
    )?;
    let website = MenuItem::with_id(app, "website", "Maestral website", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit Maestral", true, None::<&str>)?;

    let mut builder = MenuBuilder::new(app).item(&status);
    if let Some(account) = update.account.as_deref() {
        let account = MenuItem::with_id(app, "account", clean_label(account), false, None::<&str>)?;
        builder = builder.item(&account);
    }
    if let Some(usage) = update.usage.as_deref() {
        let usage = MenuItem::with_id(app, "usage", clean_label(usage), false, None::<&str>)?;
        builder = builder.item(&usage);
    }

    builder = builder
        .separator()
        .item(&open_app)
        .item(&open_folder)
        .separator()
        .item(&toggle_sync)
        .item(&snooze)
        .item(&resume_notifications)
        .separator();

    let heading = MenuItem::with_id(app, "recent-heading", "Recent changes", false, None::<&str>)?;
    builder = builder.item(&heading);
    if update.recent_changes.is_empty() {
        let empty = MenuItem::with_id(
            app,
            "recent-empty",
            "No recent changes",
            false,
            None::<&str>,
        )?;
        builder = builder.item(&empty);
    } else {
        for (index, change) in update.recent_changes.iter().take(5).enumerate() {
            let item = MenuItem::with_id(
                app,
                format!("recent-{index}"),
                clean_label(change),
                false,
                None::<&str>,
            )?;
            builder = builder.item(&item);
        }
    }

    builder
        .separator()
        .item(&website)
        .separator()
        .item(&quit)
        .build()
}

fn clean_label(value: &str) -> String {
    value.replace(['\n', '\r'], " ").chars().take(100).collect()
}

fn handle_menu_event(app: &AppHandle, event: tauri::menu::MenuEvent) {
    match event.id().as_ref() {
        "show" => show_main_window(app),
        "quit" => quit(app),
        action => {
            let _ = app.emit("tray-action", action);
        }
    }
}

fn quit(app: &AppHandle) {
    let app = app.clone();
    let config_name = app.state::<TrayState>().config_name();
    tauri::async_runtime::spawn(async move {
        let _ = timeout(
            Duration::from_secs(5),
            rpc::call(&config_name, "shutdown_daemon", None),
        )
        .await;
        app.exit(0);
    });
}

pub fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

#[tauri::command]
pub fn update_tray(app: AppHandle, update: TrayUpdate) -> Result<(), String> {
    rpc::validate_config_name(&update.config_name).map_err(|error| error.to_string())?;
    app.state::<TrayState>()
        .set_config_name(&update.config_name)?;
    let tray = app
        .tray_by_id("maestral")
        .ok_or_else(|| "The Maestral tray icon is not available".to_owned())?;
    let menu = build_menu(&app, &update).map_err(to_string)?;
    tray.set_menu(Some(menu)).map_err(to_string)?;
    tray.set_tooltip(Some(format!("Maestral: {}", clean_label(&update.status))))
        .map_err(to_string)
}

fn to_string(error: tauri::Error) -> String {
    error.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cleans_untrusted_menu_labels() {
        assert_eq!(clean_label("one\ntwo\rthree"), "one two three");
        assert_eq!(clean_label(&"x".repeat(120)).chars().count(), 100);
    }

    #[test]
    fn remembers_the_config_to_stop_on_quit() {
        let state = TrayState::default();
        assert_eq!(state.config_name(), "maestral");
        state.set_config_name("work").unwrap();
        assert_eq!(state.config_name(), "work");
    }
}
