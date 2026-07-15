//! Tauri shell: wires the clipboard watcher to the store and exposes history
//! commands to the React overlay.

use std::sync::Arc;

use base64::Engine;
use movo_clipboard::{Sensitivity, Watcher};
use movo_store::{Record, Store};
use tauri::{Emitter, Manager, State};

/// Copy an item's text back onto the system clipboard.
// ponytail: text only. Image copy-back and OS-level auto-paste keystroke are
// phase 3 (overlay + hotkey); add when that phase lands.
#[tauri::command]
fn copy_item(id: String, store: State<Arc<Store>>) -> Result<(), String> {
    let text = store
        .plain_text(&id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "item has no text payload".to_string())?;
    movo_clipboard::write_text(&text).map_err(|e| e.to_string())
}

#[tauri::command]
fn list_items(limit: Option<u32>, store: State<Arc<Store>>) -> Result<Vec<Record>, String> {
    store.list(limit.unwrap_or(200)).map_err(|e| e.to_string())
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

pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            let dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&dir)?;
            let store = Arc::new(Store::open(dir.join("history.db"))?);
            app.manage(store.clone());

            let handle = app.handle().clone();
            let watcher = Watcher::spawn(move |item, source| {
                // Privacy gate 1: drop anything from excluded apps (password
                // managers) before it ever touches the store.
                if let Some(app) = &source {
                    if movo_clipboard::is_excluded_source(app) {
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
            delete_item,
            toggle_favorite,
            copy_item,
            image_data,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Movo");
}
