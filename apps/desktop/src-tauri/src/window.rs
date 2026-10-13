//! Shared native frame, trusted auxiliary windows and native confirmations.
use std::{path::PathBuf, sync::atomic::Ordering};
use tauri::{Emitter, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

#[cfg(windows)]
mod native;

pub struct DesktopWindows {
    pub(crate) profile: PathBuf,
    pub lifecycle: tokio::sync::Mutex<()>,
    pub closing: std::sync::atomic::AtomicBool,
    pending_settings_tab: std::sync::Mutex<Option<String>>,
}

impl DesktopWindows {
    pub fn new(profile: PathBuf) -> Self {
        Self {
            profile,
            lifecycle: tokio::sync::Mutex::new(()),
            closing: std::sync::atomic::AtomicBool::new(false),
            pending_settings_tab: std::sync::Mutex::new(None),
        }
    }
}

pub fn trusted_navigation(url: &reqwest::Url) -> bool {
    url.origin().ascii_serialization() == "https://tauri.localhost"
        || (cfg!(debug_assertions) && url.origin().ascii_serialization() == "http://localhost:1420")
}

/// Setup runs on the owning UI thread; auxiliary windows dispatch to it below.
pub fn install(window: &WebviewWindow) -> Result<(), String> {
    #[cfg(windows)]
    // SAFETY: callers run on the window's UI thread with a live Tauri handle.
    unsafe {
        native::install(window.hwnd().map_err(|error| error.to_string())?.0)
    }
    #[cfg(not(windows))]
    {
        let _ = window;
        Ok(())
    }
}

async fn install_async(window: &WebviewWindow) -> Result<(), String> {
    let owned = window.clone();
    let (sender, receiver) = tokio::sync::oneshot::channel();
    window
        .run_on_main_thread(move || {
            let _ = sender.send(install(&owned));
        })
        .map_err(|error| error.to_string())?;
    receiver.await.map_err(|error| error.to_string())?
}

pub fn apply_material(window: &WebviewWindow) -> bool {
    let dark = window.theme().ok().map(|theme| theme == tauri::Theme::Dark);
    let mica = window_vibrancy::apply_mica(window, dark).is_ok();
    let themed = window.clone();
    window.on_window_event(move |event| {
        if mica {
            if let tauri::WindowEvent::ThemeChanged(theme) = event {
                let _ = window_vibrancy::apply_mica(&themed, Some(*theme == tauri::Theme::Dark));
            }
        }
    });
    mica
}

pub fn close_auxiliary(app: &tauri::AppHandle) {
    crate::popup::destroy_all(app);
    for label in ["settings", "shortcuts"] {
        if let Some(window) = app.get_webview_window(label) {
            let _ = window.destroy();
        }
    }
}

pub fn show_ready(window: &WebviewWindow) -> Result<(), String> {
    if window.label() == "settings" {
        let state = window.state::<DesktopWindows>();
        let pending = state.pending_settings_tab.lock().unwrap().take();
        if let Some(tab) = pending {
            window
                .emit("truespace:settings-tab", serde_json::json!({ "tab": tab }))
                .map_err(|error| error.to_string())?;
        }
    }
    window.show().map_err(|error| error.to_string())?;
    crate::popup::prewarm(window);
    Ok(())
}

fn settings_tab(tab: Option<&str>) -> Result<&str, String> {
    match tab.unwrap_or("connection") {
        tab @ ("connection" | "language" | "calendar" | "ai" | "devices" | "about") => Ok(tab),
        _ => Err("Unknown settings section".into()),
    }
}

async fn open_auxiliary(
    app: tauri::AppHandle,
    caller: WebviewWindow,
    label: &'static str,
    tab: Option<String>,
) -> Result<(), String> {
    if caller.label() != "main" {
        return Err("Only the main window can open a companion window".into());
    }
    let windows = app.state::<DesktopWindows>();
    // Rapid clicks cannot race to build two WebViews with the same label.
    let _creation = windows.lifecycle.lock().await;
    if windows.closing.load(Ordering::Acquire) {
        return Err("The application is closing".into());
    }
    let main = app
        .get_webview_window("main")
        .ok_or("Main window is closed")?;
    if let Some(window) = app.get_webview_window(label) {
        if let Some(tab) = tab {
            if !window.is_visible().map_err(|error| error.to_string())? {
                // The view has not installed its tab listener yet. desktop_show
                // delivers the most recent request once the shared panel mounts.
                *windows.pending_settings_tab.lock().unwrap() = Some(tab);
                return Ok(());
            }
            window
                .emit("truespace:settings-tab", serde_json::json!({ "tab": tab }))
                .map_err(|error| error.to_string())?;
        }
        window.unminimize().map_err(|error| error.to_string())?;
        window.show().map_err(|error| error.to_string())?;
        return window.set_focus().map_err(|error| error.to_string());
    }
    if label == "settings" {
        *windows.pending_settings_tab.lock().unwrap() = None;
    }
    // Routes are built exclusively from a fixed label and validated tab.
    let route = match tab {
        Some(tab) => format!("/?desktopWindow=settings&tab={tab}"),
        None => "/?desktopWindow=shortcuts".to_string(),
    };
    let (width, height, min_width, min_height) = if label == "settings" {
        (960.0, 720.0, 640.0, 480.0)
    } else {
        (720.0, 600.0, 560.0, 400.0)
    };
    let window = WebviewWindowBuilder::new(&app, label, WebviewUrl::App(route.into()))
        .title("")
        .inner_size(width, height)
        .min_inner_size(min_width, min_height)
        .center()
        .parent(&main)
        .map_err(|error| error.to_string())?
        .visible(false)
        .transparent(true)
        .decorations(true)
        .use_https_scheme(true)
        .zoom_hotkeys_enabled(false)
        .disable_drag_drop_handler()
        .data_directory(windows.profile.clone())
        .on_navigation(trusted_navigation)
        .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
        .build()
        .map_err(|error| error.to_string())?;
    if let Err(error) = install_async(&window).await {
        let _ = window.destroy();
        return Err(error);
    }
    apply_material(&window);
    crate::popup::track_owner(&window);
    if windows.closing.load(Ordering::Acquire) {
        let _ = window.destroy();
        return Err("The application is closing".into());
    }
    // Frontend reveals itself after mounting; recover an invisible failed bootstrap.
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_secs(10)).await;
        let _ = window.show();
    });
    Ok(())
}

#[tauri::command]
pub async fn desktop_open_settings(
    app: tauri::AppHandle,
    window: WebviewWindow,
    tab: Option<String>,
) -> Result<(), String> {
    let tab = settings_tab(tab.as_deref())?.to_string();
    open_auxiliary(app, window, "settings", Some(tab)).await
}

#[tauri::command]
pub async fn desktop_open_shortcuts(
    app: tauri::AppHandle,
    window: WebviewWindow,
) -> Result<(), String> {
    open_auxiliary(app, window, "shortcuts", None).await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn auxiliary_routes_reject_untrusted_tabs_and_origins() {
        assert_eq!(settings_tab(None).unwrap(), "connection");
        assert_eq!(settings_tab(Some("devices")).unwrap(), "devices");
        assert_eq!(settings_tab(Some("about")).unwrap(), "about");
        for tab in [
            "",
            "../",
            "connection&url=https://example.com",
            "language#x",
        ] {
            assert!(settings_tab(Some(tab)).is_err());
        }
        for url in [
            "https://tauri.localhost.evil/",
            "http://tauri.localhost/",
            "https://example.com/",
            "http://localhost:1421/",
            "data:text/html,test",
        ] {
            assert!(!trusted_navigation(&reqwest::Url::parse(url).unwrap()));
        }
        assert!(trusted_navigation(
            &reqwest::Url::parse("https://tauri.localhost/?desktopWindow=settings").unwrap()
        ));
    }
}
