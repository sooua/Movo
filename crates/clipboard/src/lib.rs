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
        Arc,
    },
    thread::{self, JoinHandle},
    time::Duration,
};

use anyhow::Result;

pub use content::{ClipItem, ClipKind};
pub use sensitive::{classify, Sensitivity};
pub use source::{foreground_app, is_excluded_source};

const POLL_INTERVAL: Duration = Duration::from_millis(150);

/// Read whatever is currently on the system clipboard, preferring text/URL
/// over image. Returns `None` for empty/blank/unsupported content.
pub fn read_current() -> Result<Option<ClipItem>> {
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
    arboard::Clipboard::new()?.set_text(text.to_owned())?;
    Ok(())
}

/// Write a stored PNG image back to the system clipboard. Decodes the PNG to the
/// RGBA8 buffer arboard expects.
pub fn write_image(png: &[u8]) -> Result<()> {
    let img = image::load_from_memory(png)?.to_rgba8();
    let (width, height) = img.dimensions();
    let data = arboard::ImageData {
        width: width as usize,
        height: height as usize,
        bytes: std::borrow::Cow::Owned(img.into_raw()),
    };
    arboard::Clipboard::new()?.set_image(data)?;
    Ok(())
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
