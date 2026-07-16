//! Clipboard content model: normalization, kind detection, content hashing.

use sha2::{Digest, Sha256};
use unicode_normalization::UnicodeNormalization;

/// The kind of a captured clipboard item.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClipKind {
    Text,
    Url,
    Image,
    Files,
}

impl ClipKind {
    pub fn as_str(self) -> &'static str {
        match self {
            ClipKind::Text => "text",
            ClipKind::Url => "url",
            ClipKind::Image => "image",
            ClipKind::Files => "files",
        }
    }
}

/// A captured clipboard item, already normalized.
#[derive(Debug, Clone)]
pub enum ClipItem {
    Text(String),
    Url(String),
    /// Rich text: HTML source kept for formatted paste-back, plus a plain-text
    /// fallback that drives kind/preview/search/dedup. Its `kind()` is still
    /// Text or Url (based on the plain text) — the HTML rides along as a
    /// sidecar so the rest of the app treats it like a normal text item.
    Rich {
        html: String,
        plain: String,
    },
    Image {
        png: Vec<u8>,
        width: usize,
        height: usize,
    },
    /// Copied files (CF_HDROP / file URLs). Paths are stored newline-joined in
    /// the plain-text payload so they index/search/preview like text; paste-back
    /// splits them and re-offers the file list.
    Files(Vec<String>),
}

impl ClipItem {
    pub fn kind(&self) -> ClipKind {
        match self {
            ClipItem::Text(_) => ClipKind::Text,
            ClipItem::Url(_) => ClipKind::Url,
            ClipItem::Rich { plain, .. } => {
                if is_url(plain) {
                    ClipKind::Url
                } else {
                    ClipKind::Text
                }
            }
            ClipItem::Image { .. } => ClipKind::Image,
            ClipItem::Files(_) => ClipKind::Files,
        }
    }

    /// Copied file paths, if this is a file item.
    pub fn files(&self) -> Option<&[String]> {
        match self {
            ClipItem::Files(paths) => Some(paths),
            _ => None,
        }
    }

    /// Build a file item from clipboard file paths/URLs. Returns `None` when the
    /// list is empty.
    pub fn from_files(paths: Vec<String>) -> Option<Self> {
        let paths: Vec<String> = paths
            .into_iter()
            .map(|p| p.trim().to_string())
            .filter(|p| !p.is_empty())
            .collect();
        if paths.is_empty() {
            None
        } else {
            Some(ClipItem::Files(paths))
        }
    }

    /// HTML source for a rich-text item (for formatted paste-back); `None` for
    /// plain text, url, and image items.
    pub fn html(&self) -> Option<&str> {
        match self {
            ClipItem::Rich { html, .. } => Some(html),
            _ => None,
        }
    }

    /// Build a rich-text item from clipboard HTML + its plain-text fallback.
    /// Returns `None` when the plain text is blank (nothing to show/search).
    pub fn from_rich(html: String, plain: &str) -> Option<Self> {
        let n = normalize_text(plain);
        if n.trim().is_empty() {
            return None;
        }
        Some(ClipItem::Rich { html, plain: n })
    }

    /// Build a text/url item from raw clipboard text. Returns `None` for
    /// blank content (ignored, per spec).
    pub fn from_text(raw: &str) -> Option<Self> {
        let n = normalize_text(raw);
        if n.trim().is_empty() {
            return None;
        }
        if is_url(&n) {
            Some(ClipItem::Url(n))
        } else {
            Some(ClipItem::Text(n))
        }
    }

    /// Build an image item from PNG bytes (as clipboard-rs returns via
    /// `RustImage::to_png`). Stored as-is — no re-encoding.
    pub fn from_png(png: Vec<u8>, width: usize, height: usize) -> Self {
        ClipItem::Image { png, width, height }
    }

    /// Stable content fingerprint. Dedup key is `kind + normalized content`.
    // ponytail: image hash is over PNG bytes; if cross-encoder dedup ever
    // matters, hash the decoded RGBA pixels instead.
    pub fn content_hash(&self) -> String {
        let mut h = Sha256::new();
        h.update(self.kind().as_str().as_bytes());
        h.update([0u8]);
        match self {
            ClipItem::Text(s) | ClipItem::Url(s) => h.update(dedup_norm(s).as_bytes()),
            ClipItem::Rich { plain, .. } => h.update(dedup_norm(plain).as_bytes()),
            ClipItem::Image { png, .. } => h.update(png),
            ClipItem::Files(paths) => h.update(paths.join("\n").as_bytes()),
        }
        let digest = h.finalize();
        let mut out = String::with_capacity(64);
        for b in digest {
            out.push_str(&format!("{b:02x}"));
        }
        out
    }

    /// Short human preview for the history list.
    pub fn preview(&self) -> String {
        match self {
            ClipItem::Text(s) | ClipItem::Url(s) | ClipItem::Rich { plain: s, .. } => {
                let t = s.trim();
                let mut p: String = t.chars().take(200).collect();
                if t.chars().count() > 200 {
                    p.push('…');
                }
                p
            }
            ClipItem::Image { width, height, .. } => format!("Image {width}×{height}"),
            ClipItem::Files(paths) => {
                let names: Vec<&str> = paths.iter().map(|p| basename(p)).collect();
                let joined = names.join(", ");
                let mut p: String = joined.chars().take(200).collect();
                if joined.chars().count() > 200 {
                    p.push('…');
                }
                p
            }
        }
    }

    pub fn plain_text(&self) -> Option<&str> {
        match self {
            ClipItem::Text(s) | ClipItem::Url(s) | ClipItem::Rich { plain: s, .. } => Some(s),
            // Files store their newline-joined paths via `files_joined()` at
            // insert time (can't borrow a temporary here).
            ClipItem::Image { .. } | ClipItem::Files(_) => None,
        }
    }

    /// Newline-joined file paths for storage/search (empty for non-file items).
    pub fn files_joined(&self) -> Option<String> {
        match self {
            ClipItem::Files(paths) => Some(paths.join("\n")),
            _ => None,
        }
    }
}

/// Normalize text for storage: unify newlines to `\n`, apply Unicode NFC.
/// Preserves case and user-typed whitespace.
pub fn normalize_text(s: &str) -> String {
    s.replace("\r\n", "\n").replace('\r', "\n").nfc().collect()
}

/// Normalization used only for hashing / dedup — additionally trims edges so
/// "abc" and "abc\n" collapse to one history entry.
fn dedup_norm(s: &str) -> String {
    normalize_text(s).trim().to_string()
}

/// Last path segment of a file path (handles both `/` and `\` separators).
fn basename(path: &str) -> &str {
    path.trim_end_matches(['/', '\\'])
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(path)
}

fn is_url(s: &str) -> bool {
    let t = s.trim();
    !t.contains(char::is_whitespace) && (t.starts_with("http://") || t.starts_with("https://"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blank_is_ignored() {
        assert!(ClipItem::from_text("   \n\t ").is_none());
    }

    #[test]
    fn url_detected() {
        assert_eq!(
            ClipItem::from_text("https://example.com").map(|i| i.kind()),
            Some(ClipKind::Url)
        );
        // text with spaces is not a url
        assert_eq!(
            ClipItem::from_text("see https://x.com").map(|i| i.kind()),
            Some(ClipKind::Text)
        );
    }

    #[test]
    fn rich_kind_follows_plain_and_dedups_with_text() {
        let rich = ClipItem::from_rich("<b>hi</b>".into(), "hi").unwrap();
        assert_eq!(rich.kind(), ClipKind::Text);
        assert_eq!(rich.html(), Some("<b>hi</b>"));
        // Rich dedups with the same plain text copied without formatting.
        let plain = ClipItem::from_text("hi").unwrap();
        assert_eq!(rich.content_hash(), plain.content_hash());
        // A url plain text yields url kind even when captured as rich.
        let rurl = ClipItem::from_rich("<a>x</a>".into(), "https://x.com").unwrap();
        assert_eq!(rurl.kind(), ClipKind::Url);
        // Blank plain text → not captured.
        assert!(ClipItem::from_rich("<i></i>".into(), "  ").is_none());
    }

    #[test]
    fn files_kind_preview_and_join() {
        let f = ClipItem::from_files(vec!["/home/a/report.pdf".into(), "/tmp/b.png".into()]).unwrap();
        assert_eq!(f.kind(), ClipKind::Files);
        assert_eq!(f.files().unwrap().len(), 2);
        // Preview is basenames only, not full paths.
        assert!(f.preview().contains("report.pdf"));
        assert!(!f.preview().contains("/home"));
        // Stored/searched as newline-joined full paths.
        assert_eq!(f.files_joined().unwrap(), "/home/a/report.pdf\n/tmp/b.png");
        // Empty / whitespace-only lists are dropped.
        assert!(ClipItem::from_files(vec![]).is_none());
        assert!(ClipItem::from_files(vec!["  ".into()]).is_none());
    }

    #[test]
    fn crlf_and_trailing_ws_dedup_together() {
        let a = ClipItem::from_text("hello world\r\n").unwrap();
        let b = ClipItem::from_text("hello world").unwrap();
        assert_eq!(a.content_hash(), b.content_hash());
    }

    #[test]
    fn different_text_differs() {
        let a = ClipItem::from_text("a").unwrap();
        let b = ClipItem::from_text("b").unwrap();
        assert_ne!(a.content_hash(), b.content_hash());
    }
}
