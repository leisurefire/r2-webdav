#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod network;
mod popup;
mod window;
use network::*;
use serde::Serialize;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{Manager, State, WebviewWindow, WebviewWindowBuilder};
use tauri_plugin_opener::OpenerExt;
use window::{desktop_open_settings, desktop_open_shortcuts, DesktopWindows};

struct Material(AtomicBool);
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Status {
    authenticated: bool,
    mica: bool,
    endpoints: Endpoints,
    version: &'static str,
}

#[tauri::command]
fn desktop_status(network: State<'_, Network>, material: State<'_, Material>) -> Status {
    Status {
        authenticated: network.has_session(),
        mica: material.0.load(Ordering::Relaxed),
        endpoints: network.endpoints.clone(),
        version: env!("CARGO_PKG_VERSION"),
    }
}

#[tauri::command]
fn desktop_show(window: WebviewWindow) -> Result<(), String> {
    window::show_ready(&window)
}

#[tauri::command]
fn desktop_open_url(app: tauri::AppHandle, url: String) -> Result<(), String> {
    let parsed = reqwest::Url::parse(&url).map_err(|_| "Invalid external URL")?;
    if !matches!(parsed.scheme(), "https" | "http")
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return Err("Only web links can be opened".into());
    }
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|error| error.to_string())
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_filter(|label| !label.starts_with("popup-"))
                .with_state_flags(
                    tauri_plugin_window_state::StateFlags::all()
                        & !tauri_plugin_window_state::StateFlags::VISIBLE,
                )
                .build(),
        )
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            desktop_status,
            desktop_login,
            desktop_clear_session,
            desktop_fetch,
            desktop_read,
            desktop_cancel,
            desktop_stage,
            desktop_write,
            desktop_upload,
            desktop_download,
            desktop_show,
            desktop_open_url,
            desktop_prepare,
            desktop_open_settings,
            desktop_open_shortcuts,
            popup::desktop_confirm,
            popup::desktop_prompt,
            popup::desktop_popup_menu,
            popup::desktop_popup_cancel,
            popup::desktop_popup_init,
            popup::desktop_popup_ready,
            popup::desktop_popup_resolve
        ])
        .setup(|app| {
            let network = Network::new()?;
            let profile = app
                .path()
                .app_local_data_dir()?
                .join("webview")
                .join(network.profile_key());
            std::fs::create_dir_all(&profile)?;
            app.manage(network);
            app.manage(DesktopWindows::new(profile.clone()));
            app.manage(popup::Popups::default());
            let config = &app.config().app.windows[0];
            let window = WebviewWindowBuilder::from_config(app, config)?
                .data_directory(profile)
                .zoom_hotkeys_enabled(false)
                .on_navigation(window::trusted_navigation)
                .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
                .build()?;
            window::install(&window)?;
            popup::track_owner(&window);
            // Tauri's set_effects reports dispatch success, not whether Windows supports Mica.
            // Check the native result so unsupported systems keep an opaque HTML background.
            let mica = window::apply_material(&window);
            let lifecycle = app.handle().clone();
            window.on_window_event(move |event| {
                if matches!(event, tauri::WindowEvent::Destroyed) {
                    lifecycle
                        .state::<DesktopWindows>()
                        .closing
                        .store(true, Ordering::Release);
                    window::close_auxiliary(&lifecycle);
                }
            });
            app.manage(Material(AtomicBool::new(mica)));
            // A bootstrap failure must still leave a visible, diagnosable window.
            let fallback = window.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_secs(10)).await;
                let _ = fallback.show();
            });
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("TrueSpace could not start");
}
