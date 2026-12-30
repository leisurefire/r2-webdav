//! Bounded, owned WebView presentation. Business actions stay in the caller.
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex,
    },
};
use tauri::{Emitter, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tokio::sync::oneshot;

#[cfg(windows)]
mod native;

#[derive(Clone, Copy, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Anchor {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PopupRequest {
    request_id: String,
    theme: &'static str,
    locale: String,
    #[serde(flatten)]
    content: Content,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ConfirmTone {
    Primary,
    Danger,
}

#[derive(Clone, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
enum Content {
    Menu {
        markup: String,
        label: String,
        min_width: f64,
        focus: String,
    },
    Confirm {
        tone: ConfirmTone,
        title: String,
        message: String,
        confirm_label: String,
        cancel_label: String,
    },
    Input {
        title: String,
        label: String,
        initial: String,
        save_label: String,
        cancel_label: String,
    },
}
impl Content {
    fn is_menu(&self) -> bool {
        matches!(self, Self::Menu { .. })
    }
}

#[derive(Clone, Deserialize, Serialize, PartialEq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum MenuReason {
    Action,
    Dismiss,
    Tab,
}

#[derive(Clone, Deserialize, Serialize, PartialEq, Debug)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MenuResult {
    action_id: Option<u32>,
    reason: MenuReason,
    #[serde(skip_serializing_if = "Option::is_none")]
    backward: Option<bool>,
}

#[derive(Clone, Deserialize, Serialize, Debug)]
#[serde(untagged)]
pub enum PopupResult {
    Menu(MenuResult),
    Confirm(bool),
    Input(String),
    Dismiss(()),
}

struct Pending {
    request: PopupRequest,
    anchor: Option<Anchor>,
    action_ids: HashSet<u32>,
    sender: oneshot::Sender<Result<PopupResult, String>>,
    ready: bool,
    disabled_owner: bool,
    client_token: Option<String>,
}
struct Slot {
    generation: u64,
    owner: WebviewWindow,
    popup: WebviewWindow,
    pending: Option<Pending>,
}

#[derive(Default)]
struct CancelledMenus(HashMap<String, VecDeque<String>>);
impl CancelledMenus {
    fn remember(&mut self, owner: &str, token: String) {
        let tokens = self.0.entry(owner.to_string()).or_default();
        if tokens.contains(&token) {
            return;
        }
        if tokens.len() == 64 {
            tokens.pop_front();
        }
        tokens.push_back(token);
    }

    fn take(&mut self, owner: &str, token: Option<&str>) -> bool {
        let Some(token) = token else {
            return false;
        };
        let removed = self.0.get_mut(owner).is_some_and(|tokens| {
            if let Some(index) = tokens.iter().position(|entry| entry == token) {
                tokens.remove(index);
                true
            } else {
                false
            }
        });
        if self.0.get(owner).is_some_and(VecDeque::is_empty) {
            self.0.remove(owner);
        }
        removed
    }
}

#[derive(Default)]
pub struct Popups {
    slots: Mutex<HashMap<String, Slot>>,
    creation: tokio::sync::Mutex<()>,
    cancelled: Mutex<CancelledMenus>,
    epoch: AtomicU64,
    sequence: AtomicU64,
}

fn owner_label(popup: &str) -> Option<&'static str> {
    match popup {
        "popup-main" => Some("main"),
        "popup-settings" => Some("settings"),
        _ => None,
    }
}

async fn on_ui<T: Send + 'static>(
    app: &tauri::AppHandle,
    task: impl FnOnce() -> T + Send + 'static,
) -> Result<T, String> {
    let (send, receive) = oneshot::channel();
    app.run_on_main_thread(move || {
        let _ = send.send(task());
    })
    .map_err(|error| error.to_string())?;
    receive.await.map_err(|error| error.to_string())
}

/// UI-thread only. Release the mutex before native calls, which can reenter events.
fn finish(
    app: &tauri::AppHandle,
    owner: &str,
    request_id: Option<&str>,
    result: Result<PopupResult, String>,
    restore_focus: bool,
) {
    let completed = {
        let state = app.state::<Popups>();
        let mut slots = state.slots.lock().unwrap();
        slots.get_mut(owner).and_then(|slot| {
            if request_id.is_some_and(|id| {
                slot.pending
                    .as_ref()
                    .is_none_or(|p| p.request.request_id != id)
            }) {
                return None;
            }
            slot.pending
                .take()
                .map(|pending| (slot.owner.clone(), slot.popup.clone(), pending))
        })
    };
    if let Some((owner, popup, pending)) = completed {
        app.state::<Popups>()
            .take_cancellation(owner.label(), pending.client_token.as_deref());
        let _ = popup.hide();
        let _ = popup.emit(
            "truespace:popup-closed",
            serde_json::json!({ "requestId": pending.request.request_id }),
        );
        if pending.disabled_owner {
            let _ = owner.set_enabled(true);
        }
        if restore_focus
            && owner.is_visible().unwrap_or(false)
            && !owner.is_minimized().unwrap_or(true)
        {
            let _ = owner.set_focus();
        }
        // Caller continuations run only after native teardown and focus restoration.
        let _ = pending.sender.send(result);
    }
}

fn dismiss_menu(app: &tauri::AppHandle, owner: &str) {
    let is_menu = app
        .state::<Popups>()
        .slots
        .lock()
        .unwrap()
        .get(owner)
        .and_then(|slot| slot.pending.as_ref())
        .is_some_and(|p| p.request.content.is_menu());
    if is_menu {
        finish(app, owner, None, Ok(PopupResult::Dismiss(())), false);
    }
}

/// Called on the UI thread by owner events, or dispatched by logout.
fn destroy_owner(app: &tauri::AppHandle, owner: &str) {
    let state = app.state::<Popups>();
    let slot = state.slots.lock().unwrap().remove(owner);
    if let Some(mut slot) = slot {
        if let Some(pending) = slot.pending.take() {
            let _ = slot.popup.emit(
                "truespace:popup-closed",
                serde_json::json!({ "requestId": pending.request.request_id }),
            );
            if pending.disabled_owner {
                let _ = slot.owner.set_enabled(true);
            }
            let _ = pending.sender.send(Ok(PopupResult::Dismiss(())));
        }
        let _ = slot.popup.destroy();
    }
}

pub fn destroy_all(app: &tauri::AppHandle) {
    // Invalidate any concurrent cold creation before dispatching UI cleanup.
    app.state::<Popups>().epoch.fetch_add(1, Ordering::AcqRel);
    app.state::<Popups>().cancelled.lock().unwrap().0.clear();
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        destroy_owner(&handle, "main");
        destroy_owner(&handle, "settings");
    });
}

pub fn track_owner(window: &WebviewWindow) {
    if !matches!(window.label(), "main" | "settings") {
        return;
    }
    let app = window.app_handle().clone();
    let owner = window.label().to_string();
    window.on_window_event(move |event| match event {
        tauri::WindowEvent::Destroyed => {
            app.state::<Popups>()
                .cancelled
                .lock()
                .unwrap()
                .0
                .remove(&owner);
            destroy_owner(&app, &owner);
        }
        tauri::WindowEvent::Moved(_)
        | tauri::WindowEvent::Resized(_)
        | tauri::WindowEvent::ScaleFactorChanged { .. } => dismiss_menu(&app, &owner),
        _ => {}
    });
}

pub fn prewarm(window: &WebviewWindow) {
    if !matches!(window.label(), "main" | "settings") {
        return;
    }
    let owner = window.clone();
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn(async move {
        let state = app.state::<Popups>();
        let _gate = state.creation.lock().await;
        if !owner.is_visible().unwrap_or(false)
            || app
                .state::<crate::window::DesktopWindows>()
                .closing
                .load(Ordering::Acquire)
        {
            return;
        }
        let epoch = state.epoch.load(Ordering::Acquire);
        let _ = state.ensure_cache(&app, &owner, epoch).await;
    });
}

fn valid_text(text: &str, max: usize, nonempty: bool) -> bool {
    text.len() <= max && !text.contains('\0') && (!nonempty || !text.is_empty())
}
fn valid_locale(locale: &str) -> bool {
    matches!(locale, "zh" | "en")
}
fn valid_anchor(anchor: Anchor) -> bool {
    [anchor.x, anchor.y, anchor.width, anchor.height]
        .iter()
        .all(|v| v.is_finite() && v.abs() <= 100_000.0)
        && anchor.width >= 0.0
        && anchor.height >= 0.0
}

impl Popups {
    fn take_cancellation(&self, owner: &str, token: Option<&str>) -> bool {
        self.cancelled.lock().unwrap().take(owner, token)
    }

    async fn request_gate(
        &self,
        owner: &str,
        token: Option<&str>,
    ) -> Option<tokio::sync::MutexGuard<'_, ()>> {
        if self.take_cancellation(owner, token) {
            return None;
        }
        let gate = self.creation.lock().await;
        if self.take_cancellation(owner, token) {
            None
        } else {
            Some(gate)
        }
    }

    async fn ensure_cache(
        &self,
        app: &tauri::AppHandle,
        owner: &WebviewWindow,
        epoch: u64,
    ) -> Result<bool, String> {
        let owner_name = owner.label().to_string();
        let missing = !self.slots.lock().unwrap().contains_key(&owner_name);
        if missing {
            let label = format!("popup-{owner_name}");
            let generation = self.sequence.fetch_add(1, Ordering::Relaxed);
            let profile = app.state::<crate::window::DesktopWindows>().profile.clone();
            let popup =
                WebviewWindowBuilder::new(app, &label, WebviewUrl::App("popup.html".into()))
                    .title("")
                    .inner_size(320.0, 240.0)
                    .visible(false)
                    .focused(false)
                    .decorations(false)
                    .resizable(false)
                    .maximizable(false)
                    .minimizable(false)
                    .skip_taskbar(true)
                    .shadow(false)
                    .transparent(true)
                    .parent(owner)
                    .map_err(|e| e.to_string())?
                    .use_https_scheme(true)
                    .zoom_hotkeys_enabled(false)
                    .disable_drag_drop_handler()
                    .data_directory(profile)
                    .on_navigation(|url| {
                        crate::window::trusted_navigation(url)
                            && url.path() == "/popup.html"
                            && url.query().is_none()
                    })
                    .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
                    .build()
                    .map_err(|e| e.to_string())?;
            let events = app.clone();
            let label = owner_name.clone();
            let event_popup = popup.clone();
            popup.on_window_event(move |event| {
                let current = events
                    .state::<Popups>()
                    .slots
                    .lock()
                    .unwrap()
                    .get(&label)
                    .is_some_and(|slot| slot.generation == generation);
                if !current {
                    return;
                }
                match event {
                    tauri::WindowEvent::CloseRequested { api, .. } => {
                        api.prevent_close();
                        finish(&events, &label, None, Ok(PopupResult::Dismiss(())), true);
                    }
                    tauri::WindowEvent::Destroyed => {
                        // Remove state before resolving; old destruction cannot affect a new cache.
                        let removed = events
                            .state::<Popups>()
                            .slots
                            .lock()
                            .unwrap()
                            .remove(&label);
                        if let Some(mut slot) = removed {
                            if let Some(pending) = slot.pending.take() {
                                if pending.disabled_owner {
                                    let _ = slot.owner.set_enabled(true);
                                }
                                let _ = pending.sender.send(Ok(PopupResult::Dismiss(())));
                            }
                        }
                    }
                    tauri::WindowEvent::Focused(false)
                        if !event_popup.is_focused().unwrap_or(false) =>
                    {
                        let shown = events
                            .state::<Popups>()
                            .slots
                            .lock()
                            .unwrap()
                            .get(&label)
                            .and_then(|slot| slot.pending.as_ref())
                            .is_some_and(|p| p.ready);
                        if shown {
                            dismiss_menu(&events, &label);
                        }
                    }
                    _ => {}
                }
            });
            // Register on the owning UI thread so destruction cannot fall
            // between checking the live HWND and adding its cache entry.
            let cache_app = app.clone();
            let cache_owner = owner.clone();
            let inserted = on_ui(app, move || -> Result<bool, String> {
                if cache_app.state::<Popups>().epoch.load(Ordering::Acquire) != epoch
                    || cache_app.get_webview_window(&owner_name).is_none()
                    || cache_app.get_webview_window(popup.label()).is_none()
                {
                    let _ = popup.destroy();
                    return Ok(false);
                }
                #[cfg(windows)]
                unsafe {
                    if let Err(error) = native::install(popup.hwnd().map_err(|e| e.to_string())?.0)
                    {
                        let _ = popup.destroy();
                        return Err(error);
                    }
                    if let Ok(hwnd) = cache_owner.hwnd() {
                        native::refresh_owner(hwnd.0);
                    }
                }
                cache_app.state::<Popups>().slots.lock().unwrap().insert(
                    owner_name,
                    Slot {
                        generation,
                        owner: cache_owner,
                        popup,
                        pending: None,
                    },
                );
                Ok(true)
            })
            .await??;
            if !inserted {
                return Ok(false);
            }
        }
        Ok(true)
    }
    #[allow(clippy::too_many_arguments)]
    async fn request(
        &self,
        app: tauri::AppHandle,
        owner: WebviewWindow,
        content: Content,
        locale: String,
        anchor: Option<Anchor>,
        action_ids: HashSet<u32>,
        client_token: Option<String>,
    ) -> Result<PopupResult, String> {
        if !matches!(owner.label(), "main" | "settings") || !valid_locale(&locale) {
            return Err("Popup is unavailable in this window".into());
        }
        let epoch = self.epoch.load(Ordering::Acquire);
        let Some(gate) = self
            .request_gate(owner.label(), client_token.as_deref())
            .await
        else {
            return Ok(PopupResult::Dismiss(()));
        };
        if self.epoch.load(Ordering::Acquire) != epoch
            || app
                .state::<crate::window::DesktopWindows>()
                .closing
                .load(Ordering::Acquire)
            || !owner.is_visible().unwrap_or(false)
            || owner.is_minimized().unwrap_or(true)
        {
            return Ok(PopupResult::Dismiss(()));
        }
        let owner_name = owner.label().to_string();
        if self
            .slots
            .lock()
            .unwrap()
            .get(&owner_name)
            .and_then(|slot| slot.pending.as_ref())
            .is_some_and(|p| !p.request.content.is_menu())
        {
            return Err("A dialog is already open for this window".into());
        }
        if !self.ensure_cache(&app, &owner, epoch).await? {
            return Ok(PopupResult::Dismiss(()));
        }
        if self.take_cancellation(&owner_name, client_token.as_deref()) {
            return Ok(PopupResult::Dismiss(()));
        }
        let (sender, receiver) = oneshot::channel();
        let request = PopupRequest {
            request_id: uuid::Uuid::new_v4().to_string(),
            theme: if owner.theme().ok() == Some(tauri::Theme::Dark) {
                "dark"
            } else {
                "light"
            },
            locale,
            content,
        };
        let request_id = request.request_id.clone();
        let activation = app.clone();
        let activation_owner = owner_name.clone();
        let lifecycle_token = client_token.clone();
        let activated = on_ui(&app, move || -> Result<bool, String> {
            if activation.state::<Popups>().epoch.load(Ordering::Acquire) != epoch {
                return Err("Popup owner changed".into());
            }
            if activation
                .state::<Popups>()
                .take_cancellation(&activation_owner, client_token.as_deref())
            {
                return Ok(false);
            }
            finish(
                &activation,
                &activation_owner,
                None,
                Ok(PopupResult::Dismiss(())),
                false,
            );
            let popup = {
                let state = activation.state::<Popups>();
                let mut slots = state.slots.lock().unwrap();
                let slot = slots
                    .get_mut(&activation_owner)
                    .ok_or("Popup owner closed")?;
                slot.pending = Some(Pending {
                    request: request.clone(),
                    anchor,
                    action_ids,
                    sender,
                    ready: false,
                    disabled_owner: false,
                    client_token,
                });
                slot.popup.clone()
            };
            let theme = if request.theme == "dark" {
                tauri::Theme::Dark
            } else {
                tauri::Theme::Light
            };
            popup.set_theme(Some(theme)).map_err(|e| e.to_string())?;
            popup
                .emit("truespace:popup-request", request)
                .map_err(|e| e.to_string())?;
            Ok(true)
        })
        .await?;
        if let Err(error) = activated {
            let failed_app = app.clone();
            let failed_owner = owner_name.clone();
            let failed_id = request_id.clone();
            let _ = on_ui(&app, move || {
                finish(
                    &failed_app,
                    &failed_owner,
                    Some(&failed_id),
                    Ok(PopupResult::Dismiss(())),
                    false,
                )
            })
            .await;
            return Err(error);
        }
        if activated == Ok(false) {
            return Ok(PopupResult::Dismiss(()));
        }
        if self.take_cancellation(&owner_name, lifecycle_token.as_deref()) {
            let cancelled_app = app.clone();
            let cancelled_owner = owner_name.clone();
            let cancelled_id = request_id.clone();
            on_ui(&app, move || {
                finish(
                    &cancelled_app,
                    &cancelled_owner,
                    Some(&cancelled_id),
                    Ok(PopupResult::Dismiss(())),
                    false,
                )
            })
            .await?;
            return Ok(PopupResult::Dismiss(()));
        }
        drop(gate);
        // Cancel the initialization timer as soon as the request settles, so
        // repeated menu opens do not retain one background task per click.
        let mut receiver = receiver;
        match tokio::time::timeout(std::time::Duration::from_secs(10), &mut receiver).await {
            Ok(answer) => answer.map_err(|_| "Popup request was interrupted".to_string())?,
            Err(_) => {
                let timer_app = app.clone();
                on_ui(&app, move || {
                    let timed_out = timer_app
                        .state::<Popups>()
                        .slots
                        .lock()
                        .unwrap()
                        .get(&owner_name)
                        .and_then(|slot| slot.pending.as_ref())
                        .is_some_and(|p| p.request.request_id == request_id && !p.ready);
                    if timed_out {
                        finish(
                            &timer_app,
                            &owner_name,
                            Some(&request_id),
                            Err("Popup did not finish loading".into()),
                            false,
                        );
                        destroy_owner(&timer_app, &owner_name);
                    }
                })
                .await?;
                receiver
                    .await
                    .map_err(|_| "Popup request was interrupted".to_string())?
            }
        }
    }
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn desktop_popup_menu(
    app: tauri::AppHandle,
    window: WebviewWindow,
    markup: String,
    label: String,
    min_width: f64,
    focus: String,
    action_ids: Vec<u32>,
    anchor: Anchor,
    locale: String,
    client_token: String,
) -> Result<Option<MenuResult>, String> {
    let unique: HashSet<_> = action_ids.iter().copied().collect();
    if !valid_text(&markup, 512 * 1024, true)
        || !valid_text(&label, 1024, false)
        || !min_width.is_finite()
        || !(0.0..=1280.0).contains(&min_width)
        || !matches!(focus.as_str(), "first" | "last" | "selected" | "search")
        || action_ids.len() > 2048
        || unique.len() != action_ids.len()
        || unique.contains(&0)
        || !valid_anchor(anchor)
        || !valid_text(&client_token, 128, true)
    {
        return Err("Invalid popup menu".into());
    }
    let state = app.state::<Popups>();
    match state
        .request(
            app.clone(),
            window,
            Content::Menu {
                markup,
                label,
                min_width,
                focus,
            },
            locale,
            Some(anchor),
            unique,
            Some(client_token),
        )
        .await?
    {
        PopupResult::Menu(result) => Ok(Some(result)),
        _ => Ok(None),
    }
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn desktop_confirm(
    app: tauri::AppHandle,
    window: WebviewWindow,
    title: String,
    message: String,
    confirm_label: String,
    cancel_label: String,
    tone: ConfirmTone,
    locale: String,
) -> Result<bool, String> {
    if !valid_text(&title, 512, true)
        || !valid_text(&message, 16_384, false)
        || !valid_text(&confirm_label, 256, true)
        || !valid_text(&cancel_label, 256, true)
        || confirm_label == cancel_label
    {
        return Err("Invalid confirmation dialog".into());
    }
    let state = app.state::<Popups>();
    Ok(matches!(
        state
            .request(
                app.clone(),
                window,
                Content::Confirm {
                    tone,
                    title,
                    message,
                    confirm_label,
                    cancel_label
                },
                locale,
                None,
                HashSet::new(),
                None
            )
            .await?,
        PopupResult::Confirm(true)
    ))
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn desktop_prompt(
    app: tauri::AppHandle,
    window: WebviewWindow,
    title: String,
    label: String,
    initial: String,
    save_label: String,
    cancel_label: String,
    locale: String,
) -> Result<Option<String>, String> {
    if !valid_text(&title, 512, true)
        || !valid_text(&label, 2048, false)
        || !valid_text(&initial, 8192, false)
        || !valid_text(&save_label, 256, true)
        || !valid_text(&cancel_label, 256, true)
        || save_label == cancel_label
    {
        return Err("Invalid input dialog".into());
    }
    let state = app.state::<Popups>();
    match state
        .request(
            app.clone(),
            window,
            Content::Input {
                title,
                label,
                initial,
                save_label,
                cancel_label,
            },
            locale,
            None,
            HashSet::new(),
            None,
        )
        .await?
    {
        PopupResult::Input(value) => Ok(Some(value)),
        _ => Ok(None),
    }
}

#[tauri::command]
pub async fn desktop_popup_cancel(
    app: tauri::AppHandle,
    window: WebviewWindow,
    client_token: String,
) -> Result<(), String> {
    if !matches!(window.label(), "main" | "settings") || !valid_text(&client_token, 128, true) {
        return Err("Invalid popup cancellation".into());
    }
    // Cancellation may overtake a request waiting for WebView creation. Retain
    // a bounded owner-scoped token until that request reaches its next await boundary.
    app.state::<Popups>()
        .cancelled
        .lock()
        .unwrap()
        .remember(window.label(), client_token.clone());
    let handle = app.clone();
    on_ui(&app, move || {
        let request_id = handle
            .state::<Popups>()
            .slots
            .lock()
            .unwrap()
            .get(window.label())
            .and_then(|slot| slot.pending.as_ref())
            .filter(|p| {
                p.request.content.is_menu()
                    && p.client_token.as_deref() == Some(client_token.as_str())
            })
            .map(|p| p.request.request_id.clone());
        if let Some(request_id) = request_id {
            finish(
                &handle,
                window.label(),
                Some(&request_id),
                Ok(PopupResult::Dismiss(())),
                false,
            );
        }
    })
    .await
}

#[tauri::command]
pub fn desktop_popup_init(
    app: tauri::AppHandle,
    window: WebviewWindow,
) -> Result<Option<PopupRequest>, String> {
    let owner = owner_label(window.label()).ok_or("Unknown popup window")?;
    Ok(app
        .state::<Popups>()
        .slots
        .lock()
        .unwrap()
        .get(owner)
        .and_then(|slot| slot.pending.as_ref())
        .map(|p| p.request.clone()))
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct Bounds {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

fn fit(area: Bounds, anchor: Bounds, width: f64, height: f64, menu: bool) -> Bounds {
    let width = width.min(area.width).max(1.0);
    let height = height.min(area.height).max(1.0);
    let mut x = if menu {
        anchor.x
    } else {
        anchor.x + (anchor.width - width) / 2.0
    };
    let mut y = if menu {
        anchor.y + anchor.height
    } else {
        anchor.y + (anchor.height - height) / 2.0
    };
    if menu && x + width > area.x + area.width {
        x = anchor.x + anchor.width - width;
    }
    if menu && y + height > area.y + area.height {
        y = anchor.y - height;
    }
    Bounds {
        x: x.clamp(area.x, area.x + area.width - width),
        y: y.clamp(area.y, area.y + area.height - height),
        width,
        height,
    }
}

fn show_measured(
    app: &tauri::AppHandle,
    popup: &WebviewWindow,
    request_id: &str,
    width: f64,
    height: f64,
) -> Result<(), String> {
    let owner_name = owner_label(popup.label()).ok_or("Unknown popup window")?;
    let (owner, anchor, menu, was_ready, client_token) = {
        let state = app.state::<Popups>();
        let slots = state.slots.lock().unwrap();
        let slot = slots.get(owner_name).ok_or("Popup owner closed")?;
        let pending = slot
            .pending
            .as_ref()
            .filter(|p| p.request.request_id == request_id)
            .ok_or("Stale popup request")?;
        (
            slot.owner.clone(),
            pending.anchor,
            pending.request.content.is_menu(),
            pending.ready,
            pending.client_token.clone(),
        )
    };
    if app
        .state::<Popups>()
        .take_cancellation(owner_name, client_token.as_deref())
    {
        finish(
            app,
            owner_name,
            Some(request_id),
            Ok(PopupResult::Dismiss(())),
            false,
        );
        return Ok(());
    }
    if !owner.is_visible().unwrap_or(false)
        || owner.is_minimized().unwrap_or(true)
        || (!was_ready && !owner.is_focused().unwrap_or(false))
    {
        finish(
            app,
            owner_name,
            Some(request_id),
            Ok(PopupResult::Dismiss(())),
            false,
        );
        return Ok(());
    }
    let position = owner.inner_position().map_err(|e| e.to_string())?;
    let size = owner.inner_size().map_err(|e| e.to_string())?;
    let owner_scale = owner.scale_factor().map_err(|e| e.to_string())?;
    let screen_anchor = if let Some(anchor) = anchor {
        Bounds {
            x: f64::from(position.x) + (anchor.x * owner_scale).clamp(0.0, size.width as f64),
            y: f64::from(position.y) + (anchor.y * owner_scale).clamp(0.0, size.height as f64),
            width: (anchor.width * owner_scale).min(size.width as f64),
            height: (anchor.height * owner_scale).min(size.height as f64),
        }
    } else {
        Bounds {
            x: position.x as f64,
            y: position.y as f64,
            width: size.width as f64,
            height: size.height as f64,
        }
    };
    let monitor = owner
        .monitor_from_point(
            screen_anchor.x + screen_anchor.width / 2.0,
            screen_anchor.y + screen_anchor.height / 2.0,
        )
        .map_err(|e| e.to_string())?
        .or(owner.current_monitor().map_err(|e| e.to_string())?)
        .ok_or("Popup monitor unavailable")?;
    let scale = monitor.scale_factor();
    let work = monitor.work_area();
    let margin = 4.0 * scale;
    let area = Bounds {
        x: work.position.x as f64 + margin,
        y: work.position.y as f64 + margin,
        width: (work.size.width as f64 - margin * 2.0).max(1.0),
        height: (work.size.height as f64 - margin * 2.0).max(1.0),
    };
    let bounds = fit(area, screen_anchor, width * scale, height * scale, menu);
    #[cfg(windows)]
    unsafe {
        native::place(
            popup.hwnd().map_err(|e| e.to_string())?.0,
            bounds.x.round() as i32,
            bounds.y.round() as i32,
            bounds.width.ceil() as i32,
            bounds.height.ceil() as i32,
        )?;
    }
    #[cfg(not(windows))]
    {
        popup
            .set_position(tauri::PhysicalPosition::new(
                bounds.x.round() as i32,
                bounds.y.round() as i32,
            ))
            .map_err(|e| e.to_string())?;
        popup
            .set_size(tauri::PhysicalSize::new(
                bounds.width.ceil() as u32,
                bounds.height.ceil() as u32,
            ))
            .map_err(|e| e.to_string())?;
    }
    if !was_ready {
        if !menu {
            owner.set_enabled(false).map_err(|e| e.to_string())?;
        }
        {
            let state = app.state::<Popups>();
            let mut slots = state.slots.lock().unwrap();
            let pending = slots
                .get_mut(owner_name)
                .and_then(|slot| slot.pending.as_mut())
                .filter(|p| p.request.request_id == request_id)
                .ok_or("Stale popup request")?;
            pending.ready = true;
            pending.disabled_owner = !menu;
        }
        popup.show().map_err(|e| e.to_string())?;
        popup.set_focus().map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub async fn desktop_popup_ready(
    app: tauri::AppHandle,
    window: WebviewWindow,
    request_id: String,
    width: f64,
    height: f64,
) -> Result<(), String> {
    if !width.is_finite()
        || !height.is_finite()
        || !(32.0..=1600.0).contains(&width)
        || !(24.0..=4096.0).contains(&height)
    {
        return Err("Invalid popup dimensions".into());
    }
    let handle = app.clone();
    on_ui(&app, move || {
        let result = show_measured(&handle, &window, &request_id, width, height);
        if result.is_err() {
            if let Some(owner) = owner_label(window.label()) {
                finish(
                    &handle,
                    owner,
                    Some(&request_id),
                    Ok(PopupResult::Dismiss(())),
                    false,
                );
            }
        }
        result
    })
    .await?
}

fn validate_result(pending: &Pending, result: &PopupResult) -> bool {
    match (&pending.request.content, result) {
        (_, PopupResult::Dismiss(())) => true,
        (Content::Menu { .. }, PopupResult::Menu(result)) => match result.reason {
            MenuReason::Action => {
                result
                    .action_id
                    .is_some_and(|id| pending.action_ids.contains(&id))
                    && result.backward.is_none()
            }
            MenuReason::Dismiss => result.action_id.is_none() && result.backward.is_none(),
            MenuReason::Tab => result.action_id.is_none(),
        },
        (Content::Confirm { .. }, PopupResult::Confirm(_)) => true,
        (Content::Input { .. }, PopupResult::Input(value)) => valid_text(value, 8192, false),
        _ => false,
    }
}

#[tauri::command]
pub async fn desktop_popup_resolve(
    app: tauri::AppHandle,
    window: WebviewWindow,
    request_id: String,
    result: PopupResult,
) -> Result<(), String> {
    let owner = owner_label(window.label()).ok_or("Unknown popup window")?;
    let handle = app.clone();
    on_ui(&app, move || {
        {
            let state = handle.state::<Popups>();
            let slots = state.slots.lock().unwrap();
            let pending = slots
                .get(owner)
                .and_then(|slot| slot.pending.as_ref())
                .filter(|p| p.request.request_id == request_id)
                .ok_or("Stale popup request")?;
            if !validate_result(pending, &result) {
                return Err("Invalid popup answer".into());
            }
            if !matches!(result, PopupResult::Dismiss(()))
                && (!pending.ready || !window.is_visible().unwrap_or(false))
            {
                return Err("Popup is not visible".into());
            }
        }
        finish(&handle, owner, Some(&request_id), Ok(result), true);
        Ok(())
    })
    .await?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn confirmation_tone_reaches_the_owned_webview() {
        for tone in ["primary", "danger"] {
            let content = Content::Confirm {
                tone: serde_json::from_value(serde_json::json!(tone)).unwrap(),
                title: "Import".into(),
                message: "Choose a backup".into(),
                confirm_label: "Import".into(),
                cancel_label: "Cancel".into(),
            };
            let value = serde_json::to_value(content).unwrap();
            assert_eq!(value["kind"], "confirm");
            assert_eq!(value["tone"], tone);
            assert_eq!(value["confirmLabel"], "Import");
        }
    }

    #[tokio::test]
    async fn cancellation_overtaking_cold_creation_never_enters_the_gate() {
        let state = std::sync::Arc::new(Popups::default());
        // Hold the same lock used by prewarming and ensure_cache. No Pending
        // entry exists while this menu waits, which reproduced the orphan menu.
        let creating = state.creation.lock().await;
        let waiter_state = state.clone();
        let (started, waiting) = oneshot::channel();
        let waiter = tokio::spawn(async move {
            let _ = started.send(());
            waiter_state
                .request_gate("main", Some("old-menu"))
                .await
                .is_none()
        });
        waiting.await.unwrap();
        assert!(state.slots.lock().unwrap().is_empty());
        state
            .cancelled
            .lock()
            .unwrap()
            .remember("main", "old-menu".into());
        drop(creating);
        assert!(
            waiter.await.unwrap(),
            "Cancelled cold requests must never activate"
        );
        assert!(
            !state.take_cancellation("main", Some("old-menu")),
            "Consumed cancellation is cleaned up"
        );
        assert!(
            state.request_gate("main", Some("new-menu")).await.is_some(),
            "A fresh menu is unaffected"
        );
    }

    #[test]
    fn cancellation_tokens_are_owner_scoped_bounded_and_consumed_once() {
        let mut cancelled = CancelledMenus::default();
        cancelled.remember("main", "matching-token".into());
        assert!(!cancelled.take("settings", Some("matching-token")));
        assert!(cancelled.take("main", Some("matching-token")));
        assert!(!cancelled.take("main", Some("matching-token")));
        assert!(cancelled.0.is_empty());
        for index in 0..70 {
            cancelled.remember("main", format!("token-{index}"));
        }
        cancelled.remember("main", "token-69".into());
        assert_eq!(cancelled.0["main"].len(), 64);
        assert!(!cancelled.take("main", Some("token-0")));
        assert!(cancelled.take("main", Some("token-69")));
        assert!(!cancelled.take("main", Some("new-token")));
    }

    #[test]
    fn placement_flips_and_clamps_across_negative_monitor_coordinates() {
        let area = Bounds {
            x: -1920.0,
            y: 0.0,
            width: 1920.0,
            height: 1040.0,
        };
        let anchor = Bounds {
            x: -40.0,
            y: 1000.0,
            width: 24.0,
            height: 24.0,
        };
        assert_eq!(
            fit(area, anchor, 280.0, 400.0, true),
            Bounds {
                x: -296.0,
                y: 600.0,
                width: 280.0,
                height: 400.0
            }
        );
        assert_eq!(fit(area, anchor, 3000.0, 2000.0, true), area);
    }

    #[test]
    fn menu_result_is_request_scoped_and_kind_checked() {
        let (sender, _) = oneshot::channel();
        let pending = Pending {
            request: PopupRequest {
                request_id: "a".into(),
                theme: "light",
                locale: "en".into(),
                content: Content::Menu {
                    markup: "<button>Open</button>".into(),
                    label: "Actions".into(),
                    min_width: 180.0,
                    focus: "first".into(),
                },
            },
            anchor: None,
            action_ids: HashSet::from([9]),
            sender,
            ready: true,
            disabled_owner: false,
            client_token: Some("test".into()),
        };
        let choice = |id| {
            PopupResult::Menu(MenuResult {
                action_id: Some(id),
                reason: MenuReason::Action,
                backward: None,
            })
        };
        assert!(validate_result(&pending, &choice(9)));
        assert!(!validate_result(&pending, &choice(10)));
        assert!(!validate_result(&pending, &PopupResult::Confirm(true)));
        assert!(validate_result(&pending, &PopupResult::Dismiss(())));
    }

    #[test]
    fn popup_inputs_are_bounded_and_owner_labels_are_fixed() {
        assert!(valid_anchor(Anchor {
            x: 0.0,
            y: 10.0,
            width: 200.0,
            height: 20.0
        }));
        assert!(!valid_anchor(Anchor {
            x: f64::NAN,
            y: 0.0,
            width: 0.0,
            height: 0.0
        }));
        assert!(!valid_text("text\0hidden", 50, false));
        assert_eq!(owner_label("popup-main"), Some("main"));
        assert_eq!(owner_label("popup-main-other"), None);
    }
}
