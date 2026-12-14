//! AI actions on a history item (summarize, translate, rewrite, or a custom
//! instruction) through any OpenAI-compatible chat completions endpoint: a
//! hosted provider or a local server such as Ollama.
//!
//! The API key lives in the OS keychain, never in config.json, and is never
//! sent back to the UI. Sensitive items (tokens, passwords) are refused before
//! anything leaves the device. A key is only ever sent over https, or plain
//! http to this machine.

use std::time::Duration;

use serde::Deserialize;
use serde_json::json;

/// Keychain entry names (service, user).
const KEY_SERVICE: &str = "Movo";
const KEY_USER: &str = "ai-api-key";
/// Cap on the text sent in one request, in characters.
const MAX_INPUT_CHARS: usize = 20_000;

/// Errors the UI turns into a message; anything else is shown as-is.
pub const ERR_NOT_CONFIGURED: &str = "ai_not_configured";
pub const ERR_SENSITIVE: &str = "ai_sensitive";
pub const ERR_NO_TEXT: &str = "ai_no_text";
pub const ERR_INSECURE_URL: &str = "ai_insecure_url";

fn key_entry() -> Result<keyring::Entry, String> {
    keyring::Entry::new(KEY_SERVICE, KEY_USER).map_err(|e| e.to_string())
}

/// Store the API key in the keychain; blank removes it.
pub fn set_key(key: &str) -> Result<(), String> {
    let entry = key_entry()?;
    let key = key.trim();
    if key.is_empty() {
        return match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(e.to_string()),
        };
    }
    entry.set_password(key).map_err(|e| e.to_string())
}

fn get_key() -> Option<String> {
    key_entry().ok()?.get_password().ok()
}

pub fn key_is_set() -> bool {
    get_key().is_some()
}

/// The chat completions URL for a base URL as users tend to paste it
/// (`https://api.example.com/v1`, with or without a trailing slash or the
/// full `/chat/completions` path). Refuses plain http except to this machine,
/// so a key never crosses the network unencrypted.
pub fn endpoint(base_url: &str) -> Result<String, String> {
    let base = base_url.trim().trim_end_matches('/');
    let base = base.strip_suffix("/chat/completions").unwrap_or(base);
    let lower = base.to_ascii_lowercase();
    let local = ["http://localhost", "http://127.0.0.1", "http://[::1]"]
        .iter()
        .any(|p| lower == *p || lower.starts_with(&format!("{p}:")) || lower.starts_with(&format!("{p}/")));
    if !(lower.starts_with("https://") || local) {
        return Err(ERR_INSECURE_URL.into());
    }
    Ok(format!("{base}/chat/completions"))
}

/// The instruction for an action. `lang` is the UI language ("zh" or "en").
pub fn instruction(action: &str, prompt: Option<&str>, lang: &str) -> Result<String, String> {
    let language = if lang == "zh" { "Simplified Chinese" } else { "English" };
    let text = match action {
        "summarize" => format!("Summarize the user's text concisely in {language}. Reply with the summary only."),
        "translate" => format!(
            "Translate the user's text into {language}. If it is already in {language}, translate it into English instead. Reply with the translation only."
        ),
        "rewrite" => "Rewrite the user's text so it is clearer and reads well, keeping its language, meaning and format. Reply with the rewritten text only.".to_string(),
        "custom" => {
            let p = prompt.map(str::trim).unwrap_or("");
            if p.is_empty() {
                return Err("empty instruction".into());
            }
            format!("{p}\n\nApply this to the user's text. Reply with the result only.")
        }
        other => return Err(format!("unknown action {other}")),
    };
    Ok(text)
}

#[derive(Deserialize)]
struct ChatResponse {
    choices: Vec<Choice>,
}
#[derive(Deserialize)]
struct Choice {
    message: Message,
}
#[derive(Deserialize)]
struct Message {
    content: Option<String>,
}

/// Send `text` with `instruction` to the configured model and return its reply.
pub async fn complete(base_url: &str, model: &str, instruction: &str, text: &str) -> Result<String, String> {
    if base_url.trim().is_empty() || model.trim().is_empty() {
        return Err(ERR_NOT_CONFIGURED.into());
    }
    let url = endpoint(base_url)?;
    let text: String = text.chars().take(MAX_INPUT_CHARS).collect();
    // reqwest is built without a bundled crypto provider; use ring, as the
    // updater does, unless one is already installed.
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        let _ = rustls::crypto::ring::default_provider().install_default();
    }
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(90))
        .build()
        .map_err(|e| e.to_string())?;
    let mut req = client.post(&url).json(&json!({
        "model": model.trim(),
        "messages": [
            { "role": "system", "content": instruction },
            { "role": "user", "content": text },
        ],
    }));
    if let Some(key) = get_key() {
        req = req.bearer_auth(key);
    }
    let res = req.send().await.map_err(|e| e.without_url().to_string())?;
    let status = res.status();
    if !status.is_success() {
        let body = res.text().await.unwrap_or_default();
        // Most providers return {"error":{"message":…}}; show that if present.
        let detail = serde_json::from_str::<serde_json::Value>(&body)
            .ok()
            .and_then(|v| v["error"]["message"].as_str().map(str::to_owned))
            .unwrap_or_else(|| body.chars().take(200).collect());
        return Err(format!("HTTP {}: {detail}", status.as_u16()));
    }
    let parsed: ChatResponse = res.json().await.map_err(|e| e.to_string())?;
    parsed
        .choices
        .into_iter()
        .next()
        .and_then(|c| c.message.content)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "empty reply".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn endpoint_accepts_common_base_urls() {
        assert_eq!(endpoint("https://api.x.com/v1").unwrap(), "https://api.x.com/v1/chat/completions");
        assert_eq!(endpoint("https://api.x.com/v1/").unwrap(), "https://api.x.com/v1/chat/completions");
        assert_eq!(
            endpoint("https://api.x.com/v1/chat/completions").unwrap(),
            "https://api.x.com/v1/chat/completions"
        );
        assert_eq!(endpoint("http://localhost:11434/v1").unwrap(), "http://localhost:11434/v1/chat/completions");
        assert_eq!(endpoint("http://127.0.0.1/v1").unwrap(), "http://127.0.0.1/v1/chat/completions");
    }

    #[test]
    fn endpoint_refuses_plain_http_to_other_hosts() {
        assert_eq!(endpoint("http://api.x.com/v1").unwrap_err(), ERR_INSECURE_URL);
        assert_eq!(endpoint("http://localhost.evil.com/v1").unwrap_err(), ERR_INSECURE_URL);
        assert_eq!(endpoint("ftp://x").unwrap_err(), ERR_INSECURE_URL);
    }

    #[test]
    fn instructions() {
        assert!(instruction("translate", None, "zh").unwrap().contains("Simplified Chinese"));
        assert!(instruction("summarize", None, "en").unwrap().contains("English"));
        assert!(instruction("custom", Some("  "), "en").is_err());
        assert!(instruction("custom", Some("Make it a list"), "en").unwrap().starts_with("Make it a list"));
        assert!(instruction("explode", None, "en").is_err());
    }
}
