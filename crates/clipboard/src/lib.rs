//! Local clipboard capture: reads text / URL / image from the system
//! clipboard and watches for changes. Content reading is cross-platform via
//! `arboard`; only the change counter is platform-specific.

mod content;
mod ocr;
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

use anyhow::{anyhow, Result};
use clipboard_rs::{
    common::RustImage, Clipboard, ClipboardContext, ContentFormat, RustImageData,
};

pub use content::{ClipItem, ClipKind};
pub use ocr::recognize_png;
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
    let ctx = ClipboardContext::new().map_err(|e| anyhow!("clipboard open: {e}"))?;
    // Rich text first: keep the HTML for formatted paste-back, with the plain
    // text (always present alongside CF_HTML) as the fallback that drives
    // kind/preview/search. Falls through to plain text if there's no HTML.
    if ctx.has(ContentFormat::Html) {
        if let (Ok(html), Ok(text)) = (ctx.get_html(), ctx.get_text()) {
            if !html.trim().is_empty() {
                if let Some(item) = ClipItem::from_rich(html, &text) {
                    return Ok(Some(item));
                }
            }
        }
    }
    if ctx.has(ContentFormat::Text) {
        if let Ok(text) = ctx.get_text() {
            if let Some(item) = ClipItem::from_text(&text) {
                return Ok(Some(item));
            }
        }
    }
    // Copied files (CF_HDROP / file URLs). Before image: a file copy may also
    // expose a thumbnail bitmap, but the file list is the useful payload.
    if ctx.has(ContentFormat::Files) {
        if let Ok(files) = ctx.get_files() {
            if let Some(item) = ClipItem::from_files(files) {
                return Ok(Some(item));
            }
        }
    }
    if ctx.has(ContentFormat::Image) {
        if let Ok(img) = ctx.get_image() {
            let (w, h) = img.get_size();
            if let Ok(png) = img.to_png() {
                return Ok(Some(ClipItem::from_png(
                    png.get_bytes().to_vec(),
                    w as usize,
                    h as usize,
                )));
            }
        }
    }
    Ok(None)
}

/// Write text back to the system clipboard.
pub fn write_text(text: &str) -> Result<()> {
    let _guard = CLIPBOARD_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let ctx = ClipboardContext::new().map_err(|e| anyhow!("clipboard open: {e}"))?;
    ctx.set_text(text.to_owned())
        .map_err(|e| anyhow!("set_text: {e}"))
}

/// Write rich text back: both HTML (formatted paste target) and a plain-text
/// fallback in one clipboard set, so plain-text fields still receive something.
pub fn write_html(html: &str, plain: &str) -> Result<()> {
    use clipboard_rs::common::ClipboardContent;
    let _guard = CLIPBOARD_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let ctx = ClipboardContext::new().map_err(|e| anyhow!("clipboard open: {e}"))?;
    ctx.set(vec![
        ClipboardContent::Html(html.to_owned()),
        ClipboardContent::Text(plain.to_owned()),
    ])
    .map_err(|e| anyhow!("set html+text: {e}"))
}

/// Put a list of file paths back on the clipboard (CF_HDROP), so the user can
/// paste the files into a file manager.
pub fn write_files(paths: &[String]) -> Result<()> {
    let _guard = CLIPBOARD_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let ctx = ClipboardContext::new().map_err(|e| anyhow!("clipboard open: {e}"))?;
    ctx.set_files(paths.to_vec())
        .map_err(|e| anyhow!("set_files: {e}"))
}

/// Write a stored PNG image back to the system clipboard. clipboard-rs decodes
/// the PNG internally, so no manual RGBA conversion is needed.
///
/// Retries on Windows error 1418 ("thread does not have a clipboard open"):
/// `set_image` writes several formats and can transiently lose the clipboard to
/// another holder (e.g. our own poll watcher). A few short retries clear it.
pub fn write_image(png: &[u8]) -> Result<()> {
    let _guard = CLIPBOARD_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut last_err = None;
    for attempt in 0..6 {
        if attempt > 0 {
            std::thread::sleep(std::time::Duration::from_millis(40));
        }
        // Rebuild the image per attempt: set_image consumes it.
        let img = match RustImageData::from_bytes(png) {
            Ok(i) => i,
            Err(e) => return Err(anyhow!("decode png: {e}")),
        };
        match ClipboardContext::new().and_then(|ctx| ctx.set_image(img)) {
            Ok(()) => return Ok(()),
            Err(e) => last_err = Some(e),
        }
    }
    Err(anyhow!(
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
