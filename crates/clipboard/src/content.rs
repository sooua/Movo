//! Clipboard content model: normalization, kind detection, content hashing.

use anyhow::Result;
use sha2::{Digest, Sha256};
use unicode_normalization::UnicodeNormalization;

/// The kind of a captured clipboard item.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClipKind {
    Text,
    Url,
    Image,
}

impl ClipKind {
    pub fn as_str(self) -> &'static str {
        match self {
            ClipKind::Text => "text",
            ClipKind::Url => "url",
            ClipKind::Image => "image",
        }
    }
}

/// A captured clipboard item, already normalized.
#[derive(Debug, Clone)]
pub enum ClipItem {
    Text(String),
    Url(String),
    Image {
        png: Vec<u8>,
        width: usize,
        height: usize,
    },
}

impl ClipItem {
    pub fn kind(&self) -> ClipKind {
        match self {
            ClipItem::Text(_) => ClipKind::Text,
            ClipItem::Url(_) => ClipKind::Url,
            ClipItem::Image { .. } => ClipKind::Image,
        }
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

    /// Build an image item from raw RGBA8 pixels (as arboard returns them),
    /// re-encoded to PNG for stable storage.
    pub fn from_rgba(width: usize, height: usize, rgba: &[u8]) -> Result<Self> {
        use image::{codecs::png::PngEncoder, ExtendedColorType, ImageEncoder};
        let mut png = Vec::new();
        PngEncoder::new(&mut png).write_image(
            rgba,
            width as u32,
            height as u32,
            ExtendedColorType::Rgba8,
        )?;
        Ok(ClipItem::Image { png, width, height })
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
            ClipItem::Image { png, .. } => h.update(png),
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
            ClipItem::Text(s) | ClipItem::Url(s) => {
                let t = s.trim();
                let mut p: String = t.chars().take(200).collect();
                if t.chars().count() > 200 {
                    p.push('…');
                }
                p
            }
            ClipItem::Image { width, height, .. } => format!("Image {width}×{height}"),
        }
    }

    pub fn plain_text(&self) -> Option<&str> {
        match self {
            ClipItem::Text(s) | ClipItem::Url(s) => Some(s),
            ClipItem::Image { .. } => None,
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
