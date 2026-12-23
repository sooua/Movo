//! Tauri shell: wires the clipboard watcher to the store and exposes history
//! commands to the React overlay.

mod ai;
mod backup;
mod config;
mod expander;
mod pairing;

use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::{Arc, Mutex},
};

use base64::Engine;
use config::{Config, Settings};
use movo_clipboard::{ClipItem, Sensitivity, Watcher};
use movo_store::{ItemFilter, Record, Sources, Store};
use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem},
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

/// Runtime capture switch. `true` = paused: the watcher drops everything.
/// Not persisted — the app always boots capturing so history never silently
/// stops after a restart.
struct CaptureGate(Arc<std::sync::atomic::AtomicBool>);

/// Notifies the sync loop to push immediately instead of waiting for the next
/// poll tick — fired on every local mutation (capture, favorite, pin, delete,
/// snippet) so changes reach peers in ~seconds. Coalesces bursts: `notify_one`
/// stores at most one permit, so a flurry of copies collapses to one extra sync.
struct SyncTrigger(Arc<tokio::sync::Notify>);

/// The overlay-summon hotkey actually registered — which may be an auto-probed
/// fallback when the user hasn't set one. Stored so the settings UI can show the
/// real chord instead of just "Auto".
struct ActiveHotkey(std::sync::Mutex<Option<String>>);

/// Handles to the tray menu items, so the frontend can relabel them in the
/// user's language (the tray is built in Rust before the UI knows the locale).
struct TrayItems {
    show: tauri::menu::MenuItem<tauri::Wry>,
    pause: tauri::menu::CheckMenuItem<tauri::Wry>,
    quit: tauri::menu::MenuItem<tauri::Wry>,
}

/// Items waiting to be pasted one per paste keystroke (the paste queue). While
/// it holds anything, the paste chord is a global shortcut that pastes the next
/// item instead of whatever is on the clipboard.
struct PasteQueue(Mutex<VecDeque<String>>);

/// The chord the paste queue takes over: the platform's own paste keystroke.
const QUEUE_KEY: &str = "CommandOrControl+V";

/// How often sensitive items are checked for expiry.
const EXPIRY_INTERVAL: std::time::Duration = std::time::Duration::from_secs(60);

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Place an item back on the system clipboard — text or image. With `plain`,
/// any text payload (rich text, file paths) goes back as plain text only.
/// Returns an error only if the item has neither payload.
fn place_on_clipboard(id: &str, store: &Store, plain: bool) -> Result<(), String> {
    if plain {
        if let Some(text) = store.plain_text(id).map_err(|e| e.to_string())? {
            return movo_clipboard::write_text(&text).map_err(|e| e.to_string());
        }
    }
    // Files: re-offer the file list (CF_HDROP) so it pastes into a file manager.
    if let Some(files) = store.files(id).map_err(|e| e.to_string())? {
        return movo_clipboard::write_files(&files).map_err(|e| e.to_string());
    }
    // Rich text: restore HTML formatting, with the plain text as fallback so
    // plain fields still receive something.
    if let Some(html) = store.html(id).map_err(|e| e.to_string())? {
        let plain = store.plain_text(id).map_err(|e| e.to_string())?.unwrap_or_default();
        return movo_clipboard::write_html(&html, &plain).map_err(|e| e.to_string());
    }
    if let Some(text) = store.plain_text(id).map_err(|e| e.to_string())? {
        return movo_clipboard::write_text(&text).map_err(|e| e.to_string());
    }
    if let Some(png) = store.image_png(id).map_err(|e| e.to_string())? {
        return movo_clipboard::write_image(&png).map_err(|e| {
            eprintln!("[movo] write_image failed ({} bytes): {e:#}", png.len());
            e.to_string()
        });
    }
    Err("item has no text or image payload".to_string())
}

/// Copy an item back onto the system clipboard (no auto-paste — see
/// [`paste_item`] for the copy-and-paste path). Handles text and image items.
#[tauri::command]
fn copy_item(id: String, plain: Option<bool>, store: State<Arc<Store>>) -> Result<(), String> {
    place_on_clipboard(&id, &store, plain.unwrap_or(false))
}

/// Put arbitrary text on the clipboard (edited text, merged items, expanded
/// snippets) without adding it to history as a new item.
#[tauri::command]
fn copy_text(text: String) -> Result<(), String> {
    movo_clipboard::write_text(&text).map_err(|e| e.to_string())
}

/// Like [`copy_text`], then hide and paste into the app behind the overlay.
#[tauri::command]
fn paste_text(text: String, app: tauri::AppHandle) -> Result<bool, String> {
    movo_clipboard::write_text(&text).map_err(|e| e.to_string())?;
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.hide();
        let _ = win.emit("overlay-hidden", ());
    }
    Ok(send_paste_keystroke())
}

/// An item's formatted version, which the edit dialog can turn into Markdown.
#[tauri::command]
fn item_html(id: String, store: State<Arc<Store>>) -> Result<Option<String>, String> {
    store.html(&id).map_err(|e| e.to_string())
}

/// Current clipboard text, used to fill a snippet's {clipboard} variable.
#[tauri::command]
fn clipboard_text() -> Option<String> {
    movo_clipboard::read_text()
}

#[tauri::command]
fn list_items(limit: Option<u32>, store: State<Arc<Store>>) -> Result<Vec<Record>, String> {
    store.list(limit.unwrap_or(200)).map_err(|e| e.to_string())
}

/// Full-text search over history (FTS5), narrowed by the list's filters. Blank
/// query returns the full list.
#[tauri::command]
fn search_items(
    query: String,
    limit: Option<u32>,
    filter: Option<ItemFilter>,
    store: State<Arc<Store>>,
) -> Result<Vec<Record>, String> {
    store
        .search_filtered(&query, &filter.unwrap_or_default(), limit.unwrap_or(200))
        .map_err(|e| e.to_string())
}

/// The apps and groups history can be narrowed to.
#[tauri::command]
fn item_sources(store: State<Arc<Store>>) -> Result<Sources, String> {
    store.sources().map_err(|e| e.to_string())
}

/// Copy an item's text, hide the overlay, then simulate the paste keystroke
/// into whatever app now has focus. Returns `true` if the keystroke was sent,
/// `false` if input simulation was unavailable (content is still on the
/// clipboard, so the user can paste manually).
#[tauri::command]
fn paste_item(
    id: String,
    plain: Option<bool>,
    app: tauri::AppHandle,
    store: State<Arc<Store>>,
) -> Result<bool, String> {
    place_on_clipboard(&id, &store, plain.unwrap_or(false))?;
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.hide();
        let _ = win.emit("overlay-hidden", ());
    }
    Ok(send_paste_keystroke())
}

/// Hide the window to the tray (Escape / close button / dismiss).
#[tauri::command]
fn hide_overlay(app: tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.hide();
        // The webview stays mounted. Tell it to drop a paste that was waiting
        // on search, so the keystroke cannot land in the app that just focused.
        let _ = win.emit("overlay-hidden", ());
    }
}

/// Whether the overlay is currently shown. A paste armed while search was in
/// flight checks this and does nothing if the user already dismissed the window.
#[tauri::command]
fn overlay_visible(app: tauri::AppHandle) -> bool {
    app.get_webview_window("main")
        .and_then(|win| win.is_visible().ok())
        .unwrap_or(false)
}

/// Minimize the window (custom titlebar button, since the frame is frameless).
#[tauri::command]
fn minimize_window(app: tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.minimize();
    }
}

#[tauri::command]
fn delete_item(id: String, store: State<Arc<Store>>, trigger: State<SyncTrigger>) -> Result<(), String> {
    store.delete(&id).map_err(|e| e.to_string())?;
    trigger.0.notify_one();
    Ok(())
}

/// Delete several items at once (multi-select).
#[tauri::command]
fn delete_items(
    ids: Vec<String>,
    store: State<Arc<Store>>,
    trigger: State<SyncTrigger>,
) -> Result<(), String> {
    for id in &ids {
        store.delete(id).map_err(|e| e.to_string())?;
    }
    trigger.0.notify_one();
    Ok(())
}

/// Set an item's label (snippet group). Blank clears it.
#[tauri::command]
fn set_label(
    id: String,
    label: String,
    store: State<Arc<Store>>,
    trigger: State<SyncTrigger>,
) -> Result<(), String> {
    store.set_label(&id, &label).map_err(|e| e.to_string())?;
    trigger.0.notify_one();
    Ok(())
}

/// Open a link from a copied item in the default browser or mail app. Only
/// http(s) and mailto links are opened; anything else is refused.
#[tauri::command]
fn open_url(url: String) -> Result<(), String> {
    let url = url.trim();
    let lower = url.to_ascii_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://") || lower.starts_with("mailto:")) {
        return Err("only http, https and mailto links can be opened".into());
    }
    // Arguments go straight to the program, never through a shell.
    #[cfg(windows)]
    let mut cmd = {
        let mut c = std::process::Command::new("rundll32");
        c.arg("url.dll,FileProtocolHandler");
        c
    };
    #[cfg(target_os = "macos")]
    let mut cmd = std::process::Command::new("open");
    #[cfg(not(any(windows, target_os = "macos")))]
    let mut cmd = std::process::Command::new("xdg-open");
    cmd.arg(url).spawn().map(|_| ()).map_err(|e| e.to_string())
}

/// Open a copied file with its default app, or show it selected in its folder.
/// Only absolute paths that exist on this machine are opened (an item synced
/// from another device can name a path that is not here). Runs off the main
/// thread: checking a path on an unreachable network share can block for long.
#[tauri::command]
async fn open_path(path: String, reveal: bool) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || open_path_blocking(&path, reveal))
        .await
        .map_err(|e| e.to_string())?
}

fn open_path_blocking(path: &str, reveal: bool) -> Result<(), String> {
    let p = std::path::Path::new(path.trim());
    if !p.is_absolute() || !p.exists() {
        return Err("file_missing".into());
    }
    // Arguments go straight to the program, never through a shell.
    #[cfg(windows)]
    let mut cmd = {
        use std::os::windows::process::CommandExt;
        // A Windows path cannot contain a double quote, so quoting is safe.
        let mut c = std::process::Command::new("explorer");
        if reveal {
            c.raw_arg(format!("/select,\"{}\"", p.display()));
        } else {
            c.raw_arg(format!("\"{}\"", p.display()));
        }
        c
    };
    #[cfg(target_os = "macos")]
    let mut cmd = {
        let mut c = std::process::Command::new("open");
        if reveal {
            c.arg("-R");
        }
        c.arg(p);
        c
    };
    #[cfg(not(any(windows, target_os = "macos")))]
    let mut cmd = {
        let mut c = std::process::Command::new("xdg-open");
        c.arg(if reveal { p.parent().unwrap_or(p) } else { p });
        c
    };
    cmd.spawn().map(|_| ()).map_err(|e| e.to_string())
}

/// Files to drag out of the window for an item, plus an icon for the drag
/// image. Image items are written to a PNG in the cache folder first; file items
/// drag their original paths (missing ones are skipped).
#[derive(serde::Serialize)]
struct DragPayload {
    paths: Vec<String>,
    icon: String,
}

/// Runs off the main thread, like [`open_path`]: the files may be on an
/// unreachable network share.
#[tauri::command]
async fn drag_payload(id: String, app: tauri::AppHandle, store: State<'_, Arc<Store>>) -> Result<DragPayload, String> {
    let store = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || drag_payload_blocking(&id, &app, &store))
        .await
        .map_err(|e| e.to_string())?
}

fn drag_payload_blocking(id: &str, app: &tauri::AppHandle, store: &Store) -> Result<DragPayload, String> {
    let dir = drag_dir(app)?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let app_icon = dir.join("icon.png");
    if !app_icon.exists() {
        std::fs::write(&app_icon, include_bytes!("../icons/64x64.png")).map_err(|e| e.to_string())?;
    }
    let path_str = |p: &std::path::Path| p.to_string_lossy().to_string();
    if let Some(files) = store.files(id).map_err(|e| e.to_string())? {
        let paths: Vec<String> = files
            .into_iter()
            .filter(|p| std::path::Path::new(p).exists())
            .collect();
        if paths.is_empty() {
            return Err("the copied files no longer exist".into());
        }
        return Ok(DragPayload { paths, icon: path_str(&app_icon) });
    }
    if let Some(png) = store.image_png(id).map_err(|e| e.to_string())? {
        let short: String = id.chars().take(8).collect();
        let file = dir.join(format!("movo-{short}.png"));
        std::fs::write(&file, &png).map_err(|e| e.to_string())?;
        let icon = match movo_clipboard::png_thumbnail(&png, 96) {
            Some(thumb) => {
                let p = dir.join(format!("thumb-{short}.png"));
                std::fs::write(&p, thumb).map_err(|e| e.to_string())?;
                p
            }
            None => app_icon,
        };
        return Ok(DragPayload { paths: vec![path_str(&file)], icon: path_str(&icon) });
    }
    Err("only images and files can be dragged as files".into())
}

fn drag_dir(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    Ok(app.path().app_cache_dir().map_err(|e| e.to_string())?.join("drag"))
}

/// Queue items to paste one per paste keystroke, then hide the window. Each
/// press of the paste chord in any app pastes the next item; the chord goes
/// back to normal once the queue is empty or cancelled.
#[tauri::command]
fn start_paste_queue(
    ids: Vec<String>,
    app: tauri::AppHandle,
    queue: State<PasteQueue>,
) -> Result<(), String> {
    if ids.is_empty() {
        return Err("nothing to queue".into());
    }
    let len = ids.len();
    *queue.0.lock().expect("paste queue mutex poisoned") = ids.into();
    let gs = app.global_shortcut();
    if !gs.is_registered(QUEUE_KEY) && !arm_queue_key(&app) {
        queue.0.lock().expect("paste queue mutex poisoned").clear();
        return Err("the paste shortcut is taken by another app".into());
    }
    let _ = app.emit("paste-queue", len);
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.hide();
        let _ = win.emit("overlay-hidden", ());
    }
    Ok(())
}

/// Empty the paste queue and give the paste chord back to the system.
#[tauri::command]
fn cancel_paste_queue(app: tauri::AppHandle, queue: State<PasteQueue>) {
    queue.0.lock().expect("paste queue mutex poisoned").clear();
    let _ = app.global_shortcut().unregister(QUEUE_KEY);
    let _ = app.emit("paste-queue", 0);
}

fn arm_queue_key(app: &tauri::AppHandle) -> bool {
    let Ok(shortcut) = QUEUE_KEY.parse::<Shortcut>() else {
        return false;
    };
    app.global_shortcut()
        .on_shortcut(shortcut, |app, _shortcut, event| {
            if event.state == ShortcutState::Pressed {
                // Shortcut (un)registration waits on the main thread, which is
                // running this handler: do the work elsewhere.
                let app = app.clone();
                std::thread::spawn(move || paste_next_queued(&app));
            }
        })
        .is_ok()
}

/// One paste-queue step: release the chord, put the next item on the
/// clipboard, replay the keystroke into the focused app, re-arm if more remain.
fn paste_next_queued(app: &tauri::AppHandle) {
    let _ = app.global_shortcut().unregister(QUEUE_KEY);
    let queue = app.state::<PasteQueue>();
    let next = queue.0.lock().expect("paste queue mutex poisoned").pop_front();
    let Some(id) = next else {
        let _ = app.emit("paste-queue", 0);
        return;
    };
    let store = app.state::<Arc<Store>>();
    if place_on_clipboard(&id, &store, false).is_ok() {
        // The user is still holding the modifier, so only the letter is sent.
        use enigo::{Direction, Enigo, Key, Keyboard, Settings};
        if let Ok(mut enigo) = Enigo::new(&Settings::default()) {
            let _ = enigo.key(Key::Unicode('v'), Direction::Click);
        }
    }
    let left = queue.0.lock().expect("paste queue mutex poisoned").len();
    if left > 0 {
        // Let the replayed keystroke land before the chord is captured again.
        std::thread::sleep(std::time::Duration::from_millis(60));
        if !arm_queue_key(app) {
            queue.0.lock().expect("paste queue mutex poisoned").clear();
        }
    }
    let _ = app.emit("paste-queue", queue.0.lock().expect("paste queue mutex poisoned").len());
}

#[tauri::command]
fn get_paused(gate: State<CaptureGate>) -> bool {
    gate.0.load(std::sync::atomic::Ordering::Relaxed)
}

#[tauri::command]
fn set_paused(paused: bool, gate: State<CaptureGate>, app: tauri::AppHandle) {
    gate.0.store(paused, std::sync::atomic::Ordering::Relaxed);
    let _ = app.emit("capture-paused", paused);
}

#[tauri::command]
fn toggle_favorite(id: String, store: State<Arc<Store>>, trigger: State<SyncTrigger>) -> Result<bool, String> {
    let v = store.toggle_favorite(&id).map_err(|e| e.to_string())?;
    trigger.0.notify_one();
    Ok(v)
}

#[tauri::command]
fn toggle_pin(id: String, store: State<Arc<Store>>, trigger: State<SyncTrigger>) -> Result<bool, String> {
    let v = store.toggle_pin(&id).map_err(|e| e.to_string())?;
    trigger.0.notify_one();
    Ok(v)
}

/// Create a user-authored snippet: a text clip inserted by hand (source
/// "snippet") and pinned so it floats to the top and is exempt from retention
/// pruning. Reuses the normal insert pipeline — snippets are just pinned clips.
#[tauri::command]
fn add_snippet(
    text: String,
    label: Option<String>,
    abbrev: Option<String>,
    store: State<Arc<Store>>,
    trigger: State<SyncTrigger>,
) -> Result<(), String> {
    let text = text.trim();
    if text.is_empty() {
        return Err("empty snippet".into());
    }
    // Check the abbreviation first, so a clash doesn't leave the snippet half-saved.
    let abbrev = abbrev.map(|a| a.trim().to_string()).filter(|a| !a.is_empty());
    if let Some(a) = &abbrev {
        if a.chars().count() > expander::MAX_ABBREV {
            return Err("abbrev_invalid".into());
        }
        let taken = store.abbreviations().map_err(|e| e.to_string())?;
        if taken.iter().any(|(t, _)| t == a) {
            return Err("abbrev_taken".into());
        }
    }
    let item = ClipItem::from_text(text).ok_or("empty snippet")?;
    let rec = store
        .insert(&item, Some("snippet"), false, "")
        .map_err(|e| e.to_string())?;
    // Absolute pin: a second submit must not toggle the snippet back off.
    if !rec.is_pinned {
        store.set_pinned(&rec.id, true).map_err(|e| e.to_string())?;
    }
    if let Some(label) = label {
        store.set_label(&rec.id, &label).map_err(|e| e.to_string())?;
    }
    if let Some(abbrev) = abbrev {
        store.set_abbrev(&rec.id, &abbrev).map_err(abbrev_error)?;
    }
    trigger.0.notify_one();
    Ok(())
}

/// Store errors for abbreviations, as codes the UI can explain.
fn abbrev_error(e: anyhow::Error) -> String {
    if e.to_string().contains("already in use") {
        "abbrev_taken".into()
    } else {
        "abbrev_invalid".into()
    }
}

/// Set a snippet's text-expander abbreviation; blank clears it.
#[tauri::command]
fn set_abbrev(
    id: String,
    abbrev: String,
    store: State<Arc<Store>>,
    trigger: State<SyncTrigger>,
) -> Result<(), String> {
    store.set_abbrev(&id, &abbrev).map_err(abbrev_error)?;
    trigger.0.notify_one();
    Ok(())
}

/// Whether an API key is saved for this AI address (the key itself never
/// leaves the backend).
#[tauri::command]
fn ai_key_set(base_url: String) -> bool {
    ai::key_is_set(&base_url)
}

/// Save the API key for an AI address in the OS keychain; blank removes it.
#[tauri::command]
fn set_ai_key(base_url: String, key: String) -> Result<(), String> {
    ai::set_key(&base_url, &key)
}

/// Run an AI action on an item and return the result text. Sensitive items
/// are refused before anything is sent.
#[tauri::command]
async fn ai_run(
    id: String,
    action: String,
    prompt: Option<String>,
    lang: String,
    store: State<'_, Arc<Store>>,
    settings: State<'_, Arc<Settings>>,
) -> Result<String, String> {
    let rec = store.get(&id).map_err(|e| e.to_string())?.ok_or("item not found")?;
    if rec.is_sensitive {
        return Err(ai::ERR_SENSITIVE.into());
    }
    let text = rec
        .plain_text
        .or(rec.ocr_text)
        .filter(|t| !t.trim().is_empty())
        .ok_or(ai::ERR_NO_TEXT)?;
    let instruction = ai::instruction(&action, prompt.as_deref(), &lang)?;
    let cfg = settings.get();
    ai::complete(&cfg.ai_base_url, &cfg.ai_model, &instruction, &text).await
}

/// Model ids the AI endpoint offers, for the model picker.
#[tauri::command]
async fn ai_models(base_url: String) -> Result<Vec<String>, String> {
    ai::models(&base_url).await
}

#[derive(serde::Serialize)]
struct BackupStatus {
    password_set: bool,
    last_ms: Option<i64>,
    last_error: Option<String>,
}

/// What Settings shows about backups.
#[tauri::command]
fn backup_status(store: State<Arc<Store>>) -> BackupStatus {
    let meta = |k: &str| store.meta_get(k).ok().flatten().filter(|v| !v.is_empty());
    BackupStatus {
        password_set: backup::password().is_some(),
        last_ms: meta("backup_last").and_then(|v| v.parse().ok()),
        last_error: meta("backup_error"),
    }
}

#[tauri::command]
fn set_backup_password(password: String) -> Result<(), String> {
    backup::set_password(&password)
}

/// Write a backup now with the saved folder and password; records the outcome
/// for [`backup_status`].
fn run_backup(store: &Store, settings: &Settings) -> Result<String, String> {
    let result = (|| {
        let dir = settings.get().backup_dir.ok_or(backup::ERR_NO_DIR)?;
        let password = backup::password().ok_or(backup::ERR_NO_PASSWORD)?;
        backup::write(store, &dir, &password, now_ms())
    })();
    match &result {
        Ok(_) => {
            let _ = store.meta_set("backup_last", &now_ms().to_string());
            let _ = store.meta_set("backup_error", "");
        }
        Err(e) => {
            let _ = store.meta_set("backup_error", e);
        }
    }
    result.map(|p| p.to_string_lossy().to_string())
}

#[tauri::command]
fn backup_now(store: State<Arc<Store>>, settings: State<Arc<Settings>>) -> Result<String, String> {
    run_backup(&store, &settings)
}

/// Merge a backup file into history. Uses `password` when given (a backup
/// from another machine), else the saved one. Returns items added or updated.
#[tauri::command]
fn restore_backup(
    path: String,
    password: Option<String>,
    store: State<Arc<Store>>,
    trigger: State<SyncTrigger>,
    app: tauri::AppHandle,
) -> Result<usize, String> {
    let password = password
        .filter(|p| !p.is_empty())
        .or_else(backup::password)
        .ok_or(backup::ERR_NO_PASSWORD)?;
    let changed = backup::restore(&store, &path, &password)?;
    if changed > 0 {
        trigger.0.notify_one();
        let _ = app.emit("clip-added", ());
    }
    Ok(changed)
}

/// Whether an app-lock PIN is configured (a non-empty verifier in `sync_meta`).
#[tauri::command]
fn pin_is_set(store: State<Arc<Store>>) -> Result<bool, String> {
    let h = store.meta_get("pin_hash").map_err(|e| e.to_string())?;
    Ok(h.is_some_and(|s| !s.is_empty()))
}

/// Set (or, with a blank `pin`, clear) the app-lock PIN. The PIN gates the UI
/// only; the local DB is plaintext by design. Stored as an Argon2id verifier.
#[tauri::command]
fn set_pin(pin: String, store: State<Arc<Store>>) -> Result<(), String> {
    let pin = pin.trim();
    let value = if pin.is_empty() {
        String::new() // clear: empty verifier reads back as "not set"
    } else if !pin_ok(pin) {
        // The field says "4 or more digits". Enforce it here so a crafted
        // invoke cannot store a one-character PIN the UI would still accept.
        return Err("pin must be 4 or more digits".into());
    } else {
        movo_crypto::hash_pin(pin).map_err(|e| e.to_string())?
    };
    store.meta_set("pin_hash", &value).map_err(|e| e.to_string())
}

/// A PIN gates the overlay, so it has to be long enough to type deliberately.
fn pin_ok(pin: &str) -> bool {
    let n = pin.chars().count();
    (4..=64).contains(&n) && pin.chars().all(|c| c.is_ascii_digit())
}

/// Check a PIN against the stored verifier. Returns true when it matches, or
/// when no PIN is set (nothing to unlock).
#[tauri::command]
fn verify_pin(pin: String, store: State<Arc<Store>>) -> Result<bool, String> {
    match store.meta_get("pin_hash").map_err(|e| e.to_string())? {
        Some(h) if !h.is_empty() => Ok(movo_crypto::verify_pin(pin.trim(), &h)),
        _ => Ok(true),
    }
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

/// Apps whose icon could not be found this session (not running, elevated,
/// or not an app at all), so they are not looked up again on every call.
static ICON_MISSES: Mutex<Option<HashSet<String>>> = Mutex::new(None);

/// A source app's icon PNG: cached in the store, else extracted from the
/// running app and cached. `retry` looks again for an app missed earlier: it
/// was just copied from, so it is running now.
fn ensure_app_icon(store: &Store, app: &str, retry: bool) -> Option<Vec<u8>> {
    if let Ok(Some(png)) = store.app_icon(app) {
        return Some(png);
    }
    let mut misses = ICON_MISSES.lock().unwrap_or_else(|e| e.into_inner());
    let misses = misses.get_or_insert_with(HashSet::new);
    if !retry && misses.contains(app) {
        return None;
    }
    match movo_clipboard::app_icon_png(app) {
        Some(png) => {
            let _ = store.set_app_icon(app, &png);
            misses.remove(app);
            Some(png)
        }
        None => {
            misses.insert(app.to_string());
            None
        }
    }
}

/// Icons for the source filter, as data URLs keyed by app. Apps without one
/// are left out and the UI shows a letter instead.
#[tauri::command]
async fn app_icons(apps: Vec<String>, store: State<'_, Arc<Store>>) -> Result<HashMap<String, String>, String> {
    let store = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        apps.into_iter()
            .filter_map(|app| {
                let png = ensure_app_icon(&store, &app, false)?;
                let b64 = base64::engine::general_purpose::STANDARD.encode(png);
                Some((app, format!("data:image/png;base64,{b64}")))
            })
            .collect()
    })
    .await
    .map_err(|e| e.to_string())
}

/// Current user settings (hotkey + extra exclusions).
#[tauri::command]
fn get_config(settings: State<Arc<Settings>>) -> Config {
    settings.get()
}

/// Persist user settings and enforce retention immediately. Returns how many
/// history rows the new limits removed, so the UI can say so. A hotkey stored
/// here is already registered live by [`set_hotkey`]; this write keeps the file
/// in sync with the other fields.
#[tauri::command]
fn set_config(
    config: Config,
    settings: State<Arc<Settings>>,
    store: State<Arc<Store>>,
    expander: State<expander::Expander>,
) -> Result<usize, String> {
    let max_items = config.max_items;
    let retention_days = config.retention_days;
    expander.set_enabled(config.expander_enabled);
    settings.set(config).map_err(|e| e.to_string())?;
    store
        .prune(max_items, retention_days)
        .map_err(|e| e.to_string())
}

/// Wipe history now. `keep_favorites` spares favorited items and pinned
/// snippets. Returns the count removed so the UI can confirm.
#[tauri::command]
fn clear_history(keep_favorites: bool, store: State<Arc<Store>>) -> Result<usize, String> {
    store.clear(keep_favorites).map_err(|e| e.to_string())
}

/// Undo a soft-delete from the overlay. Returns whether a row was restored.
#[tauri::command]
fn restore_item(id: String, store: State<Arc<Store>>, trigger: State<SyncTrigger>) -> Result<bool, String> {
    let restored = store.restore(&id).map_err(|e| e.to_string())?;
    if restored {
        trigger.0.notify_one();
    }
    Ok(restored)
}

/// Clear items older than `days` (favorites and pinned snippets are kept).
/// Returns the count removed.
#[tauri::command]
fn clear_history_before(days: u32, store: State<Arc<Store>>) -> Result<usize, String> {
    let cutoff = now_ms() - (days as i64) * 86_400_000;
    store.clear_before(cutoff, true).map_err(|e| e.to_string())
}

/// Export history to a JSON file in the user's Downloads folder; returns the
/// written path. Image bytes are omitted (only a `has_image` flag) to keep the
/// file lean — text/url payloads export in full. Sensitive items are included
/// but flagged, so treat the file as plaintext-sensitive.
#[tauri::command]
fn export_history(app: tauri::AppHandle, store: State<Arc<Store>>) -> Result<String, String> {
    #[derive(serde::Serialize)]
    struct Exported {
        id: String,
        kind: String,
        text: Option<String>,
        has_image: bool,
        source_app: Option<String>,
        is_favorite: bool,
        is_sensitive: bool,
        created_at: i64,
    }
    let rows = store.changes_since(None).map_err(|e| e.to_string())?;
    let items: Vec<Exported> = rows
        .into_iter()
        .filter(|r| !r.is_deleted)
        .map(|r| Exported {
            id: r.id,
            kind: r.kind,
            text: r.plain_text,
            has_image: r.image_png.is_some(),
            source_app: r.source_app,
            is_favorite: r.is_favorite,
            is_sensitive: r.is_sensitive,
            created_at: r.created_at,
        })
        .collect();
    let json = serde_json::to_string_pretty(&items).map_err(|e| e.to_string())?;
    let dir = app
        .path()
        .download_dir()
        .or_else(|_| app.path().app_data_dir())
        .map_err(|e| e.to_string())?;
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let path = dir.join(format!("movo-history-{ts}.json"));
    std::fs::write(&path, json).map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().to_string())
}

/// On-disk size of the history database in bytes (main file plus the WAL/shm
/// sidecars), so Settings can show how much space history is using.
#[tauri::command]
fn db_size(app: tauri::AppHandle) -> Result<u64, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let total = ["history.db", "history.db-wal", "history.db-shm"]
        .iter()
        .filter_map(|f| std::fs::metadata(dir.join(f)).ok())
        .map(|m| m.len())
        .sum();
    Ok(total)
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

/// Show + focus the overlay. Every way of summoning it goes through here: the
/// frontend re-locks on `overlay-shown` when a PIN is set. A window that is
/// already up is only focused, so what the user is doing in it stays.
fn show_overlay(win: &WebviewWindow) {
    let was_visible = matches!(win.is_visible(), Ok(true));
    let _ = win.show();
    let _ = win.set_focus();
    if !was_visible {
        // Tell the frontend to refresh + focus its search box on each summon.
        let _ = win.emit("overlay-shown", ());
    }
}

/// Show + focus the overlay, or hide it if already visible (hotkey toggle).
fn toggle_overlay(win: &WebviewWindow) {
    if matches!(win.is_visible(), Ok(true)) {
        let _ = win.hide();
        let _ = win.emit("overlay-hidden", ());
    } else {
        show_overlay(win);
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

/// (Re)register the overlay toggle hotkey: clear existing, then try `preferred`
/// (if any) followed by the fallback candidates, keeping the first free one.
/// Returns the accelerator that actually registered.
fn register_overlay_hotkey(app: &tauri::AppHandle, preferred: Option<&str>) -> Option<String> {
    let gs = app.global_shortcut();
    let _ = gs.unregister_all();
    let candidates = preferred.into_iter().chain(HOTKEY_CANDIDATES.iter().copied());
    for cand in candidates {
        let Ok(shortcut) = cand.parse::<Shortcut>() else {
            continue;
        };
        let ok = gs
            .on_shortcut(shortcut, move |app, _shortcut, event| {
                if event.state == ShortcutState::Pressed {
                    if let Some(win) = app.get_webview_window("main") {
                        toggle_overlay(&win);
                    }
                }
            })
            .is_ok();
        if ok {
            return Some(cand.to_string());
        }
    }
    None
}

/// Re-register the overlay hotkey live (no restart) and persist it. `CommandOrControl`
/// maps to ⌘ on macOS and Ctrl elsewhere. Empty `accel` = auto-probe a free chord.
/// Returns the accelerator that actually registered.
#[tauri::command]
fn set_hotkey(
    app: tauri::AppHandle,
    accel: String,
    settings: State<Arc<Settings>>,
    active_hotkey: State<ActiveHotkey>,
) -> Result<String, String> {
    let pref = accel.trim();
    let active = register_overlay_hotkey(&app, if pref.is_empty() { None } else { Some(pref) })
        .ok_or_else(|| "no free hotkey could be registered".to_string())?;
    let mut cfg = settings.get();
    cfg.hotkey = if pref.is_empty() { None } else { Some(pref.to_string()) };
    settings.set(cfg).map_err(|e| e.to_string())?;
    *active_hotkey.0.lock().expect("active hotkey mutex poisoned") = Some(active.clone());
    Ok(active)
}

/// Target OS (`macos` / `windows` / `linux`), so the UI can show ⌘ vs Ctrl.
#[tauri::command]
fn platform() -> String {
    std::env::consts::OS.to_string()
}

/// The overlay-summon hotkey currently registered (the auto-probed fallback when
/// none is configured), so Settings can show the real chord.
#[tauri::command]
fn active_hotkey(state: State<ActiveHotkey>) -> Option<String> {
    state.0.lock().expect("active hotkey mutex poisoned").clone()
}

/// Relabel the tray menu in the user's language. The frontend owns the
/// translations and pushes them on load and whenever the language changes; the
/// tray itself is built in Rust before the UI locale is known.
#[tauri::command]
fn set_tray_labels(show: String, pause: String, quit: String, items: State<TrayItems>) {
    let _ = items.show.set_text(show);
    let _ = items.pause.set_text(pause);
    let _ = items.quit.set_text(quit);
}

// macOS requires Accessibility permission for our synthesized paste keystroke
// (enigo). Reading the frontmost app does not. `AXIsProcessTrusted` reports
// whether we're allowed; the ApplicationServices framework provides it.
#[cfg(target_os = "macos")]
#[link(name = "ApplicationServices", kind = "framework")]
extern "C" {
    // Returns a C `Boolean` (u8: 0/1), not a Rust bool.
    fn AXIsProcessTrusted() -> u8;
}

/// Whether the app may synthesize keystrokes (auto-paste). Always true off
/// macOS, where no such permission exists.
#[tauri::command]
fn accessibility_trusted() -> bool {
    #[cfg(target_os = "macos")]
    {
        unsafe { AXIsProcessTrusted() != 0 }
    }
    #[cfg(not(target_os = "macos"))]
    {
        true
    }
}

/// Open macOS System Settings at Privacy & Security → Accessibility so the user
/// can grant Movo permission to auto-paste. No-op on other platforms.
#[tauri::command]
fn open_accessibility_settings() {
    #[cfg(target_os = "macos")]
    {
        let _ = std::process::Command::new("open")
            .arg("x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility")
            .spawn();
    }
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        // Auto-update (checked from the frontend via the updater plugin) +
        // process (relaunch after install). Endpoint + signing pubkey live in
        // tauri.conf.json; the private signing key is user/CI-held, never here.
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_drag::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&dir)?;
            let settings = Arc::new(Settings::load(&dir));
            ai::migrate_key(&settings.get().ai_base_url);
            app.manage(settings.clone());

            // Runtime capture pause switch — shared with the watcher and toggled
            // from the tray / settings. Starts active (not persisted).
            let capture_gate = Arc::new(std::sync::atomic::AtomicBool::new(false));
            app.manage(CaptureGate(capture_gate.clone()));

            // Immediate-sync signal: local mutations fire this to push now
            // instead of waiting for the poll tick. Shared with the sync loop
            // (waits on it), the watcher, and the mutation commands (fire it).
            let sync_trigger = Arc::new(tokio::sync::Notify::new());
            app.manage(SyncTrigger(sync_trigger.clone()));

            // Global hotkey → toggle overlay. Registered on the Rust side (no
            // frontend capability needed); the user's configured chord first,
            // then fallbacks. Re-registered live by the `set_hotkey` command.
            let configured = settings.get().hotkey;
            let active = register_overlay_hotkey(app.handle(), configured.as_deref());
            match &active {
                Some(h) => eprintln!("[movo] overlay hotkey: {h}"),
                None => eprintln!("[movo] no hotkey could be registered (all candidates taken)"),
            }
            app.manage(ActiveHotkey(std::sync::Mutex::new(active)));

            // Closing the window hides it to the tray instead of quitting — the
            // tray "Quit" is the only real exit (the app keeps watching the
            // clipboard in the background).
            if let Some(win) = app.get_webview_window("main") {
                let hide_win = win.clone();
                win.on_window_event(move |event| {
                    if let WindowEvent::CloseRequested { api, .. } = event {
                        api.prevent_close();
                        let _ = hide_win.hide();
                        let _ = hide_win.emit("overlay-hidden", ());
                    }
                });
            }

            // System tray: the only quit path (the window is a hidden overlay
            // with no taskbar entry). Left-click toggles the overlay; the menu
            // offers explicit Show / Quit.
            let show = MenuItem::with_id(app, "show", "Show Movo", true, None::<&str>)?;
            let pause = CheckMenuItem::with_id(
                app, "pause", "Pause capture", true, false, None::<&str>,
            )?;
            let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
            // Managed so the frontend can relabel them once it knows the locale.
            app.manage(TrayItems {
                show: show.clone(),
                pause: pause.clone(),
                quit: quit.clone(),
            });
            let menu = Menu::with_items(app, &[&show, &pause, &quit])?;
            let mut tray = TrayIconBuilder::new()
                .tooltip("Movo")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event({
                    let gate = capture_gate.clone();
                    let pause_item = pause.clone();
                    move |app, event| match event.id.as_ref() {
                        "show" => {
                            if let Some(win) = app.get_webview_window("main") {
                                show_overlay(&win);
                            }
                        }
                        "pause" => {
                            let paused = !gate.load(std::sync::atomic::Ordering::Relaxed);
                            gate.store(paused, std::sync::atomic::Ordering::Relaxed);
                            let _ = pause_item.set_checked(paused);
                            let _ = app.emit("capture-paused", paused);
                        }
                        "quit" => app.exit(0),
                        _ => {}
                    }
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
            app.manage(PasteQueue(Mutex::new(VecDeque::new())));

            // After an upgrade the search index is completed while the app runs.
            {
                let store = store.clone();
                std::thread::spawn(move || {
                    let mut retry = 1;
                    loop {
                        match store.index_pending(50) {
                            Ok(true) => {
                                retry = 1;
                                std::thread::sleep(std::time::Duration::from_millis(20));
                            }
                            Ok(false) => break,
                            // A busy or full disk may recover.
                            Err(e) => {
                                eprintln!("[movo] search index: {e}");
                                std::thread::sleep(std::time::Duration::from_secs(retry));
                                retry = (retry * 2).min(300);
                            }
                        }
                    }
                });
            }

            // Text expander: installs its keyboard hook only while switched on.
            let expander = expander::Expander::new(expander::Context {
                store: store.clone(),
                settings: settings.clone(),
            });
            expander.set_enabled(settings.get().expander_enabled);
            app.manage(expander);

            // Scheduled backups: check every 10 minutes whether one is due.
            {
                let (store, settings) = (store.clone(), settings.clone());
                std::thread::spawn(move || loop {
                    std::thread::sleep(std::time::Duration::from_secs(600));
                    let Some(hours) = settings.get().backup_interval_hours else { continue };
                    let last: i64 = store
                        .meta_get("backup_last")
                        .ok()
                        .flatten()
                        .and_then(|v| v.parse().ok())
                        .unwrap_or(0);
                    if now_ms() - last >= i64::from(hours) * 3_600_000 {
                        if let Err(e) = run_backup(&store, &settings) {
                            eprintln!("[movo] scheduled backup failed: {e}");
                        }
                    }
                });
            }

            // Drag-out copies from the last session are no longer in use.
            if let Ok(d) = drag_dir(app.handle()) {
                let _ = std::fs::remove_dir_all(d);
            }

            // Expire sensitive items on a timer: they must go even when nothing
            // new is copied.
            {
                let store = store.clone();
                let settings = settings.clone();
                let handle = app.handle().clone();
                let trigger = sync_trigger.clone();
                tauri::async_runtime::spawn(async move {
                    loop {
                        if let Some(min) = settings.get().sensitive_ttl_minutes {
                            let cutoff = now_ms() - i64::from(min) * 60_000;
                            match store.expire_sensitive(cutoff) {
                                Ok(0) => {}
                                Ok(_) => {
                                    let _ = handle.emit("clip-added", ());
                                    trigger.notify_one();
                                }
                                Err(e) => eprintln!("[movo] sensitive expiry failed: {e}"),
                            }
                        }
                        tokio::time::sleep(EXPIRY_INTERVAL).await;
                    }
                });
            }

            // Phase-5 pairing state: durable device identity + founding group
            // key (created on first run). Commands use it to add/revoke devices.
            app.manage(pairing::SyncState::init(store.clone())?);

            // Bring up the sync node and a LAN auto-dial loop: sync with each
            // allowlisted peer (mDNS resolves its address) immediately on any
            // local change (SyncTrigger) and at worst every SYNC_INTERVAL as a
            // fallback. The group key is shared with the node, so pairing/
            // revocation apply live.
            {
                let sync_state = app.state::<pairing::SyncState>();
                let sk = sync_state.iroh_secret();
                let keys = sync_state.keys();
                let sync_store = store.clone();
                let sync_signal = sync_trigger.clone();
                let merged_handle = app.handle().clone();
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

                    // Refresh the UI live when a peer's changes land, so a synced
                    // clip shows on this device within a beat (reuses the
                    // clip-added event the frontend already re-queries on).
                    let merged = node.merged_signal();
                    tauri::async_runtime::spawn(async move {
                        loop {
                            merged.notified().await;
                            let _ = merged_handle.emit("clip-added", ());
                        }
                    });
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
                        // Push immediately when a local change fires the signal,
                        // otherwise fall back to the poll interval.
                        tokio::select! {
                            _ = sync_signal.notified() => {}
                            _ = tokio::time::sleep(SYNC_INTERVAL) => {}
                        }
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
            let watch_trigger = sync_trigger.clone();
            let watcher = Watcher::spawn(move |item, source| {
                // Capture paused from the tray/settings: drop everything.
                if capture_gate.load(std::sync::atomic::Ordering::Relaxed) {
                    return;
                }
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
                // Split flagged secrets into "key" (token/API key) vs "password"
                // (high-entropy) so the UI can filter them separately.
                let (is_sensitive, secret_kind) = match movo_clipboard::classify(&item) {
                    Sensitivity::Blocked(reason) => {
                        eprintln!("[movo] dropped sensitive clipboard content ({reason})");
                        return;
                    }
                    Sensitivity::Sensitive(reason) => {
                        (true, if reason == "high_entropy" { "password" } else { "key" })
                    }
                    Sensitivity::Normal => (false, ""),
                };
                match store.insert(&item, source.as_deref(), is_sensitive, secret_kind) {
                    Ok(rec) => {
                        // Cache the source app's icon while it is still running.
                        if let Some(app) = source.clone() {
                            let (store, handle) = (store.clone(), handle.clone());
                            std::thread::spawn(move || {
                                let cached = matches!(store.app_icon(&app), Ok(Some(_)));
                                if !cached && ensure_app_icon(&store, &app, true).is_some() {
                                    let _ = handle.emit("app-icon", ());
                                }
                            });
                        }
                        // Recognise text in new images off the watcher thread,
                        // then refresh the list once it's searchable.
                        if rec.has_image && rec.ocr_text.is_none() && watch_settings.get().ocr_enabled {
                            if let ClipItem::Image { png, .. } = &item {
                                let png = png.clone();
                                let id = rec.id.clone();
                                let (store, handle, trigger) =
                                    (store.clone(), handle.clone(), watch_trigger.clone());
                                std::thread::spawn(move || {
                                    if let Some(text) = movo_clipboard::recognize_text(&png) {
                                        if store.set_ocr_text(&id, &text).is_ok() {
                                            let _ = handle.emit("clip-added", ());
                                            trigger.notify_one();
                                        }
                                    }
                                });
                            }
                        }
                        let _ = handle.emit("clip-added", rec);
                        // Push this new item to peers now, not on the next tick.
                        watch_trigger.notify_one();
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
            restore_item,
            delete_items,
            set_label,
            open_url,
            open_path,
            app_icons,
            item_sources,
            ai_models,
            drag_payload,
            start_paste_queue,
            cancel_paste_queue,
            copy_text,
            paste_text,
            clipboard_text,
            item_html,
            toggle_favorite,
            toggle_pin,
            add_snippet,
            pin_is_set,
            set_pin,
            verify_pin,
            db_size,
            accessibility_trusted,
            open_accessibility_settings,
            active_hotkey,
            set_tray_labels,
            copy_item,
            paste_item,
            hide_overlay,
            overlay_visible,
            minimize_window,
            image_data,
            get_config,
            set_config,
            clear_history,
            clear_history_before,
            export_history,
            validate_hotkey,
            set_hotkey,
            platform,
            get_autostart,
            set_autostart,
            get_paused,
            set_paused,
            pairing::sync_info,
            pairing::list_devices,
            pairing::pairing_start,
            pairing::pairing_join,
            pairing::remove_device,
            set_abbrev,
            ai_key_set,
            set_ai_key,
            ai_run,
            backup_status,
            set_backup_password,
            backup_now,
            restore_backup,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Movo");
}
