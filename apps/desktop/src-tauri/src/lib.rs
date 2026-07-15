//! Tauri shell: wires the clipboard watcher to the store and exposes history
//! commands to the React overlay.

mod config;
mod pairing;

use std::sync::Arc;

use base64::Engine;
use config::{Config, Settings};
use movo_clipboard::{Sensitivity, Watcher};
use movo_store::{Record, Store};
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Emitter, Manager, State, WebviewWindow, WindowEvent,
};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

/// Global hotkey candidates to summon the overlay, tried in order — the first
/// one not already claimed by another app wins. Machines often run other tools
/// (clipboard managers, IME) that grab common chords, so a single fixed hotkey
/// isn't reliable. `CmdOrCtrl`/modifiers are parsed per-OS. A global shortcut
/// pre-empts the focused app. User-configurable hotkey comes with settings.
/// How often the background loop dials each paired device on the LAN.
/// ponytail: fixed 20s poll; make configurable if it ever feels laggy or chatty.
const SYNC_INTERVAL: std::time::Duration = std::time::Duration::from_secs(20);

const HOTKEY_CANDIDATES: &[&str] = &[
    "CommandOrControl+Alt+H",
    "CommandOrControl+Alt+Z",
    "CommandOrControl+Alt+B",
    "CommandOrControl+Shift+Y",
    "CommandOrControl+Alt+Backslash",
];

/// Place an item back on the system clipboard — text or image. Returns an error
/// only if the item has neither payload.
fn place_on_clipboard(id: &str, store: &Store) -> Result<(), String> {
    if let Some(text) = store.plain_text(id).map_err(|e| e.to_string())? {
        return movo_clipboard::write_text(&text).map_err(|e| e.to_string());
    }
    if let Some(png) = store.image_png(id).map_err(|e| e.to_string())? {
        return movo_clipboard::write_image(&png).map_err(|e| e.to_string());
    }
    Err("item has no text or image payload".to_string())
}

/// Copy an item back onto the system clipboard (no auto-paste — see
/// [`paste_item`] for the copy-and-paste path). Handles text and image items.
#[tauri::command]
fn copy_item(id: String, store: State<Arc<Store>>) -> Result<(), String> {
    place_on_clipboard(&id, &store)
}

#[tauri::command]
fn list_items(limit: Option<u32>, store: State<Arc<Store>>) -> Result<Vec<Record>, String> {
    store.list(limit.unwrap_or(200)).map_err(|e| e.to_string())
}

/// Full-text search over history (FTS5). Blank query returns the full list.
#[tauri::command]
fn search_items(
    query: String,
    limit: Option<u32>,
    store: State<Arc<Store>>,
) -> Result<Vec<Record>, String> {
    store
        .search(&query, limit.unwrap_or(200))
        .map_err(|e| e.to_string())
}

/// Copy an item's text, hide the overlay, then simulate the paste keystroke
/// into whatever app now has focus. Returns `true` if the keystroke was sent,
/// `false` if input simulation was unavailable (content is still on the
/// clipboard, so the user can paste manually).
#[tauri::command]
fn paste_item(id: String, app: tauri::AppHandle, store: State<Arc<Store>>) -> Result<bool, String> {
    place_on_clipboard(&id, &store)?;
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.hide();
    }
    Ok(send_paste_keystroke())
}

/// Hide the window to the tray (Escape / close button / dismiss).
#[tauri::command]
fn hide_overlay(app: tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.hide();
    }
}

/// Minimize the window (custom titlebar button, since the frame is frameless).
#[tauri::command]
fn minimize_window(app: tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.minimize();
    }
}

#[tauri::command]
fn delete_item(id: String, store: State<Arc<Store>>) -> Result<(), String> {
    store.delete(&id).map_err(|e| e.to_string())
}

#[tauri::command]
fn toggle_favorite(id: String, store: State<Arc<Store>>) -> Result<bool, String> {
    store.toggle_favorite(&id).map_err(|e| e.to_string())
}

/// PNG bytes for an image item, as a `data:` URL for direct <img> rendering.
#[tauri::command]
fn image_data(id: String, store: State<Arc<Store>>) -> Result<Option<String>, String> {
    let png = store.image_png(&id).map_err(|e| e.to_string())?;
    Ok(png.map(|bytes| {
        let b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
        format!("data:image/png;base64,{b64}")
    }))
}

/// Current user settings (hotkey + extra exclusions).
#[tauri::command]
fn get_config(settings: State<Arc<Settings>>) -> Config {
    settings.get()
}

/// Persist user settings. A changed hotkey takes effect on next launch (the
/// overlay is summonable via the current hotkey until then).
#[tauri::command]
fn set_config(config: Config, settings: State<Arc<Settings>>) -> Result<(), String> {
    settings.set(config).map_err(|e| e.to_string())
}

/// Wipe history now. `keep_favorites` spares favorited items. Returns the count
/// removed so the UI can confirm.
#[tauri::command]
fn clear_history(keep_favorites: bool, store: State<Arc<Store>>) -> Result<usize, String> {
    store.clear(keep_favorites).map_err(|e| e.to_string())
}

/// True if `accel` is a parseable global-shortcut accelerator, so the settings
/// panel can flag a typo before it silently falls back to auto-probe on restart.
/// Blank is treated as valid (blank = auto-probe a free chord).
#[tauri::command]
fn validate_hotkey(accel: String) -> bool {
    let a = accel.trim();
    a.is_empty() || a.parse::<Shortcut>().is_ok()
}

/// Whether Movo is registered to launch at login.
#[tauri::command]
fn get_autostart(app: tauri::AppHandle) -> bool {
    use tauri_plugin_autostart::ManagerExt;
    app.autolaunch().is_enabled().unwrap_or(false)
}

/// Enable/disable launch at login.
#[tauri::command]
fn set_autostart(app: tauri::AppHandle, enabled: bool) -> Result<(), String> {
    use tauri_plugin_autostart::ManagerExt;
    let launcher = app.autolaunch();
    if enabled {
        launcher.enable()
    } else {
        launcher.disable()
    }
    .map_err(|e| e.to_string())
}

/// Show + focus the overlay, or hide it if already visible (hotkey toggle).
fn toggle_overlay(win: &WebviewWindow) {
    if matches!(win.is_visible(), Ok(true)) {
        let _ = win.hide();
    } else {
        let _ = win.show();
        let _ = win.set_focus();
        // Tell the frontend to refresh + focus its search box on each summon.
        let _ = win.emit("overlay-shown", ());
    }
}

/// Best-effort paste keystroke (Cmd+V on macOS, Ctrl+V elsewhere). Returns
/// `false` if the input backend is unavailable so the caller can degrade to
/// copy-only. The modifier is always released, even on partial failure.
fn send_paste_keystroke() -> bool {
    use enigo::{Direction, Enigo, Key, Keyboard, Settings};

    // ponytail: fixed 120ms lets the OS return focus to the prior app after
    // hide(). Make configurable if paste lands in the wrong window on slower
    // machines.
    std::thread::sleep(std::time::Duration::from_millis(120));

    let mut enigo = match Enigo::new(&Settings::default()) {
        Ok(e) => e,
        Err(_) => return false,
    };
    #[cfg(target_os = "macos")]
    let modifier = Key::Meta;
    #[cfg(not(target_os = "macos"))]
    let modifier = Key::Control;

    let _ = enigo.key(modifier, Direction::Press);
    let pasted = enigo.key(Key::Unicode('v'), Direction::Click).is_ok();
    let _ = enigo.key(modifier, Direction::Release);
    pasted
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .setup(|app| {
            let dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&dir)?;
            let settings = Arc::new(Settings::load(&dir));
            app.manage(settings.clone());

            // Global hotkey → toggle overlay. Registered entirely on the Rust
            // side, so no frontend capability grant is required. Try the user's
            // configured chord first (if any), then fall back to candidates,
            // keeping the first that's free; a clash must not abort startup
            // (other tools commonly hold common chords).
            let configured = settings.get().hotkey;
            let candidates = configured
                .as_deref()
                .into_iter()
                .chain(HOTKEY_CANDIDATES.iter().copied());
            let mut active_hotkey = None;
            for cand in candidates {
                let Ok(shortcut) = cand.parse::<Shortcut>() else {
                    continue;
                };
                let registered = app
                    .global_shortcut()
                    .on_shortcut(shortcut, move |app, _shortcut, event| {
                        if event.state == ShortcutState::Pressed {
                            if let Some(win) = app.get_webview_window("main") {
                                toggle_overlay(&win);
                            }
                        }
                    })
                    .is_ok();
                if registered {
                    active_hotkey = Some(cand.to_string());
                    break;
                }
            }
            match active_hotkey {
                Some(h) => eprintln!("[movo] overlay hotkey: {h}"),
                None => eprintln!(
                    "[movo] no hotkey could be registered (all candidates taken); \
                     overlay cannot be summoned until one is freed"
                ),
            }

            // Closing the window hides it to the tray instead of quitting — the
            // tray "Quit" is the only real exit (the app keeps watching the
            // clipboard in the background).
            if let Some(win) = app.get_webview_window("main") {
                let hide_win = win.clone();
                win.on_window_event(move |event| {
                    if let WindowEvent::CloseRequested { api, .. } = event {
                        api.prevent_close();
                        let _ = hide_win.hide();
                    }
                });
            }

            // System tray: the only quit path (the window is a hidden overlay
            // with no taskbar entry). Left-click toggles the overlay; the menu
            // offers explicit Show / Quit.
            let show = MenuItem::with_id(app, "show", "Show Movo", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show, &quit])?;
            let mut tray = TrayIconBuilder::new()
                .tooltip("Movo")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => {
                        if let Some(win) = app.get_webview_window("main") {
                            let _ = win.show();
                            let _ = win.set_focus();
                        }
                    }
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        if let Some(win) = tray.app_handle().get_webview_window("main") {
                            toggle_overlay(&win);
                        }
                    }
                });
            if let Some(icon) = app.default_window_icon() {
                tray = tray.icon(icon.clone());
            }
            tray.build(app)?;

            let store = Arc::new(Store::open(dir.join("history.db"))?);
            app.manage(store.clone());

            // Phase-5 pairing state: durable device identity + founding group
            // key (created on first run). Commands use it to add/revoke devices.
            app.manage(pairing::SyncState::init(store.clone())?);

            // Bring up the sync node and a LAN auto-dial loop: every interval,
            // sync with each allowlisted peer (mDNS resolves its address). The
            // group key is shared with the node, so pairing/revocation apply live.
            {
                let sync_state = app.state::<pairing::SyncState>();
                let sk = sync_state.iroh_secret();
                let keys = sync_state.keys();
                let sync_store = store.clone();
                tauri::async_runtime::spawn(async move {
                    let node = match movo_sync::SyncNode::spawn_from_bytes(
                        sk,
                        sync_store.clone(),
                        keys,
                    )
                    .await
                    {
                        Ok(n) => n,
                        Err(e) => {
                            eprintln!("[movo] sync node failed to start: {e:#}");
                            return;
                        }
                    };
                    eprintln!("[movo] sync node up: {}", node.endpoint_id());
                    loop {
                        for d in sync_store.list_devices().unwrap_or_default() {
                            if d.endpoint_id.is_empty() {
                                continue;
                            }
                            if let Err(e) = node.sync_peer(&d.endpoint_id).await {
                                // Peer offline / unreachable is normal on a LAN;
                                // log and try again next round.
                                eprintln!("[movo] sync with {} failed: {e:#}", d.name);
                            }
                        }
                        tokio::time::sleep(SYNC_INTERVAL).await;
                    }
                });
            }

            // Enforce retention once at startup (catches items that aged out
            // while the app was closed).
            let boot_cfg = settings.get();
            if let Err(e) = store.prune(boot_cfg.max_items, boot_cfg.retention_days) {
                eprintln!("[movo] startup prune failed: {e}");
            }

            let handle = app.handle().clone();
            let watch_settings = settings.clone();
            let watcher = Watcher::spawn(move |item, source| {
                // Privacy gate 1: drop anything from excluded apps — built-in
                // password-manager defaults plus the user's configured list —
                // before it ever touches the store.
                if let Some(app) = &source {
                    if movo_clipboard::is_excluded_source(app)
                        || watch_settings.is_user_excluded(app)
                    {
                        eprintln!("[movo] skipped clipboard from excluded app: {app}");
                        return;
                    }
                }
                // Privacy gate 2: never store private keys; flag tokens/secrets.
                let is_sensitive = match movo_clipboard::classify(&item) {
                    Sensitivity::Blocked(reason) => {
                        eprintln!("[movo] dropped sensitive clipboard content ({reason})");
                        return;
                    }
                    Sensitivity::Sensitive(_) => true,
                    Sensitivity::Normal => false,
                };
                match store.insert(&item, source.as_deref(), is_sensitive) {
                    Ok(rec) => {
                        let _ = handle.emit("clip-added", rec);
                        // Enforce retention as history grows (cheap no-op when
                        // under the limits).
                        let cfg = watch_settings.get();
                        if let Err(e) = store.prune(cfg.max_items, cfg.retention_days) {
                            eprintln!("[movo] prune failed: {e}");
                        }
                    }
                    Err(e) => eprintln!("[movo] insert failed: {e}"),
                }
            });
            // Keep the watcher alive for the app's lifetime.
            app.manage(watcher);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            list_items,
            search_items,
            delete_item,
            toggle_favorite,
            copy_item,
            paste_item,
            hide_overlay,
            minimize_window,
            image_data,
            get_config,
            set_config,
            clear_history,
            validate_hotkey,
            get_autostart,
            set_autostart,
            pairing::sync_info,
            pairing::list_devices,
            pairing::pairing_start,
            pairing::pairing_join,
            pairing::remove_device,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Movo");
}
