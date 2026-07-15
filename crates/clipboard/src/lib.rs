//! Local clipboard capture: reads text / URL / image from the system
//! clipboard and watches for changes. Content reading is cross-platform via
//! `arboard`; only the change counter is platform-specific.

mod content;
mod platform;
mod sensitive;
mod source;

use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    thread::{self, JoinHandle},
    time::Duration,
};

use anyhow::Result;

pub use content::{ClipItem, ClipKind};
pub use sensitive::{classify, Sensitivity};
pub use source::{foreground_app, is_excluded_source};

const POLL_INTERVAL: Duration = Duration::from_millis(150);

/// Serializes every Win32 clipboard open within THIS process. The poll watcher
/// (read_current, every 150ms) and paste-back (write_*) run on different
/// threads; without this, the watcher grabs the clipboard to read our own
/// half-written image the instant `set_image`'s EmptyClipboard bumps the
/// sequence number — leaving `SetClipboardData` with no open clipboard
/// (Windows error 1418). Text writes are fast enough to usually dodge it;
/// images (large DIB) don't. ponytail: intra-process lock; external clipboard
/// holders still need the retry loop in `write_image`.
static CLIPBOARD_LOCK: Mutex<()> = Mutex::new(());

/// Read whatever is currently on the system clipboard, preferring text/URL
/// over image. Returns `None` for empty/blank/unsupported content.
pub fn read_current() -> Result<Option<ClipItem>> {
    let _guard = CLIPBOARD_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut cb = arboard::Clipboard::new()?;
    if let Ok(text) = cb.get_text() {
        if let Some(item) = ClipItem::from_text(&text) {
            return Ok(Some(item));
        }
    }
    if let Ok(img) = cb.get_image() {
        return Ok(Some(ClipItem::from_rgba(
            img.width, img.height, &img.bytes,
        )?));
    }
    Ok(None)
}

/// Write text back to the system clipboard.
pub fn write_text(text: &str) -> Result<()> {
    let _guard = CLIPBOARD_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    arboard::Clipboard::new()?.set_text(text.to_owned())?;
    Ok(())
}

/// Write a stored PNG image back to the system clipboard. Decodes the PNG to the
/// RGBA8 buffer arboard expects.
///
/// Retries on Windows error 1418 ("thread does not have a clipboard open"):
/// `set_image` writes several formats and can transiently lose the clipboard to
/// another holder (e.g. our own poll watcher). A few short retries clear it.
pub fn write_image(png: &[u8]) -> Result<()> {
    let img = image::load_from_memory(png)?.to_rgba8();
    let (width, height) = img.dimensions();
    let raw = img.into_raw();
    let _guard = CLIPBOARD_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut last_err = None;
    for attempt in 0..6 {
        if attempt > 0 {
            std::thread::sleep(std::time::Duration::from_millis(40));
        }
        let data = arboard::ImageData {
            width: width as usize,
            height: height as usize,
            bytes: std::borrow::Cow::Borrowed(&raw),
        };
        match arboard::Clipboard::new().and_then(|mut cb| cb.set_image(data)) {
            Ok(()) => return Ok(()),
            Err(e) => last_err = Some(e),
        }
    }
    Err(anyhow::anyhow!(
        "clipboard set_image failed after retries: {}",
        last_err.expect("loop ran at least once")
    ))
}

/// A running clipboard watcher. Dropping it stops the background thread.
pub struct Watcher {
    stop: Arc<AtomicBool>,
    handle: Option<JoinHandle<()>>,
}

impl Watcher {
    /// Spawn a background thread that calls `on_item` for each new clipboard
    /// entry. Errors reading a single change are ignored (the clipboard may be
    /// momentarily locked); the next poll retries.
    pub fn spawn<F>(on_item: F) -> Self
    where
        F: Fn(ClipItem, Option<String>) + Send + 'static,
    {
        let stop = Arc::new(AtomicBool::new(false));
        let stop_thread = stop.clone();
        let handle = thread::spawn(move || {
            // Capture whatever is already on the clipboard at launch (dedup
            // makes re-capturing across restarts harmless).
            if let Ok(Some(item)) = read_current() {
                on_item(item, source::foreground_app());
            }
            let mut last = platform::change_count();
            while !stop_thread.load(Ordering::Relaxed) {
                thread::sleep(POLL_INTERVAL);
                let now = platform::change_count();
                if now == last {
                    continue;
                }
                last = now;
                // Read the source app before the clipboard, while the copying
                // app is still (usually) foreground.
                let source = source::foreground_app();
                if let Ok(Some(item)) = read_current() {
                    on_item(item, source);
                }
            }
        });
        Watcher {
            stop,
            handle: Some(handle),
        }
    }
}

impl Drop for Watcher {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
    }
}
