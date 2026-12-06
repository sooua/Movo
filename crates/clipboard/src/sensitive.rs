//! Minimal sensitive-content classifier (phase-4 first cut).
//!
//! Multi-signal, not regex-only: structural markers (private-key armor),
//! known secret token shapes, and a high-entropy heuristic. Kept deliberately
//! small — the goal is to stop obvious secrets (keys, tokens, passwords) from
//! being stored/synced in the clear, not to be exhaustive.

use std::sync::OnceLock;

use regex::Regex;

use crate::ClipItem;

/// Outcome of scanning an item.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Sensitivity {
    /// Store and sync normally.
    Normal,
    /// Store locally but flag; excluded from sync (once sync exists). Reason is
    /// a stable short tag for logs (never the content).
    Sensitive(&'static str),
    /// Never store (private keys, seed phrases).
    Blocked(&'static str),
}

/// Classify a captured item.
pub fn classify(item: &ClipItem) -> Sensitivity {
    let text = match item {
        ClipItem::Text(s) | ClipItem::Url(s) | ClipItem::Rich { plain: s, .. } => s.as_str(),
        // The image bytes are not a secret by themselves. Recognized text is
        // classified before it is indexed (`Store::attach_recognized_text`).
        // File paths aren't secrets — stored as-is.
        ClipItem::Image { .. } | ClipItem::Files(_) => return Sensitivity::Normal,
    };

    if is_private_key(text) {
        return Sensitivity::Blocked("private_key");
    }
    // ponytail: BIP39 seed-phrase detection needs the 2048-word list to avoid
    // blocking ordinary 12-word prose (blocking is destructive). Add the list
    // + check here when wallet users matter; skipped for now.

    if let Some(reason) = secret_token(text) {
        return Sensitivity::Sensitive(reason);
    }
    if is_high_entropy_secret(text) {
        return Sensitivity::Sensitive("high_entropy");
    }
    Sensitivity::Normal
}

fn is_private_key(text: &str) -> bool {
    text.contains("-----BEGIN") && text.contains("PRIVATE KEY")
}

/// Match known secret token shapes. Returns a stable reason tag.
fn secret_token(text: &str) -> Option<&'static str> {
    for (re, reason) in patterns() {
        if re.is_match(text) {
            return Some(reason);
        }
    }
    None
}

fn patterns() -> &'static [(Regex, &'static str)] {
    static P: OnceLock<Vec<(Regex, &'static str)>> = OnceLock::new();
    P.get_or_init(|| {
        let mk = |p: &str| Regex::new(p).expect("valid regex");
        vec![
            (
                mk(r"eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}"),
                "jwt",
            ),
            (mk(r"AKIA[0-9A-Z]{16}"), "aws_access_key"),
            (mk(r"gh[pousr]_[A-Za-z0-9]{36,}"), "github_token"),
            (mk(r"glpat-[A-Za-z0-9_-]{20,}"), "gitlab_token"),
            (mk(r"sk-[A-Za-z0-9]{20,}"), "openai_key"),
            (mk(r"xox[baprs]-[A-Za-z0-9-]{10,}"), "slack_token"),
            (mk(r"AIza[0-9A-Za-z_-]{35}"), "google_api_key"),
            (mk(r"(?i)bearer\s+[A-Za-z0-9._-]{20,}"), "bearer_token"),
            (
                mk(r"(?i)(postgres|mysql|mongodb(\+srv)?)://[^:\s]+:[^@\s]+@"),
                "db_connection_string",
            ),
        ]
    })
}

/// Heuristic: a single opaque token (no whitespace) that is long, mixes ≥3
/// character classes, and has high Shannon entropy → likely a password/secret.
fn is_high_entropy_secret(text: &str) -> bool {
    let t = text.trim();
    if t.len() < 20 || t.len() > 200 || t.chars().any(char::is_whitespace) {
        return false;
    }
    // URLs, hosts, and file paths are structured, not opaque secrets — any real
    // token embedded in one is still caught by the pattern list above. This also
    // covers scheme-less forms like `github.com/user/repo` (no `://`), which
    // otherwise trip the entropy heuristic.
    if is_url_or_host(t) {
        return false;
    }
    if char_classes(t) < 3 {
        return false;
    }
    shannon_entropy(t) > 3.5
}

/// A URL, path, or bare hostname (`foo.bar.com`) — structured, not an opaque
/// secret token.
fn is_url_or_host(t: &str) -> bool {
    if t.contains("://") || t.contains('/') {
        return true;
    }
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$").unwrap())
        .is_match(t)
}

fn char_classes(s: &str) -> u8 {
    let (mut lo, mut up, mut di, mut sy) = (false, false, false, false);
    for c in s.chars() {
        if c.is_ascii_lowercase() {
            lo = true;
        } else if c.is_ascii_uppercase() {
            up = true;
        } else if c.is_ascii_digit() {
            di = true;
        } else {
            sy = true;
        }
    }
    [lo, up, di, sy].iter().filter(|b| **b).count() as u8
}

fn shannon_entropy(s: &str) -> f64 {
    let mut counts = std::collections::HashMap::new();
    let n = s.chars().count() as f64;
    for c in s.chars() {
        *counts.entry(c).or_insert(0u32) += 1;
    }
    -counts
        .values()
        .map(|&c| {
            let p = c as f64 / n;
            p * p.log2()
        })
        .sum::<f64>()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn t(s: &str) -> Sensitivity {
        classify(&ClipItem::Text(s.to_string()))
    }

    #[test]
    fn private_key_blocked() {
        let key = "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----";
        assert_eq!(t(key), Sensitivity::Blocked("private_key"));
    }

    #[test]
    fn tokens_flagged_not_blocked() {
        assert_eq!(
            t("AKIAIOSFODNN7EXAMPLE"),
            Sensitivity::Sensitive("aws_access_key")
        );
        assert!(matches!(
            t("eyJhbGciOi.eyJzdWIiOi.SflKxwRJSM"),
            Sensitivity::Sensitive("jwt")
        ));
        assert_eq!(
            t("ghp_1234567890abcdefghijklmnopqrstuvwxyz"),
            Sensitivity::Sensitive("github_token")
        );
    }

    #[test]
    fn ordinary_text_and_urls_are_normal() {
        assert_eq!(t("hello world, meet me at 5pm"), Sensitivity::Normal);
        assert_eq!(t("https://example.com/page?q=1"), Sensitivity::Normal);
        // a hex git sha is only 2 char-classes -> not flagged
        assert_eq!(
            t("e3f3c109fa8e4df4bcc33e18b3df60d5aa11bb22"),
            Sensitivity::Normal
        );
    }

    #[test]
    fn scheme_less_urls_and_hosts_not_flagged() {
        // Regression: a bare GitHub path (no scheme) tripped the entropy
        // heuristic (3 char classes, entropy > 3.5) → false-positive secret.
        assert_eq!(
            t("github.com/reallysec/RST-Prometheus-AI-Copilot"),
            Sensitivity::Normal
        );
        assert_eq!(t("sub.example.co.uk"), Sensitivity::Normal);
    }

    #[test]
    fn high_entropy_password_flagged() {
        assert_eq!(
            t("Xk9$mP2vLq8!zR4nW7bT"),
            Sensitivity::Sensitive("high_entropy")
        );
    }
}
