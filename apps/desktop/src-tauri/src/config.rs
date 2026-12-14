//! User settings persisted as a small JSON file in the app data dir. Kept
//! deliberately tiny (serde_json is already a dependency; no config crate /
//! store plugin needed for one object).

use std::{
    path::{Path, PathBuf},
    sync::Mutex,
};

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct Config {
    /// User-chosen global hotkey accelerator (e.g. `CommandOrControl+Alt+H`).
    /// `None` = auto-probe a free chord at startup.
    pub hotkey: Option<String>,
    /// Extra source-app substrings to exclude, merged with the built-in
    /// password-manager defaults. Matched case-insensitively.
    pub excluded_apps: Vec<String>,
    /// Retention: keep at most this many non-favorite items. `None` = unlimited.
    pub max_items: Option<u32>,
    /// Retention: drop non-favorite items older than this many days. `None` =
    /// keep forever. Favorites are exempt from both limits.
    pub retention_days: Option<u32>,
    /// Delete sensitive items (tokens, passwords) this many minutes after
    /// capture. `None` = keep them like any other item.
    pub sensitive_ttl_minutes: Option<u32>,
    /// Recognise text in copied images so they can be searched.
    pub ocr_enabled: bool,
    /// Replace typed snippet abbreviations in any app (Windows). Off by
    /// default: it needs a system-wide keyboard hook.
    pub expander_enabled: bool,
    /// OpenAI-compatible endpoint and model for AI actions; blank = off.
    /// The API key is kept in the OS keychain, not here.
    pub ai_base_url: String,
    pub ai_model: String,
    /// Folder encrypted backups are written to; `None` = backups off.
    pub backup_dir: Option<String>,
    /// Back up automatically every this many hours; `None` = only on demand.
    pub backup_interval_hours: Option<u32>,
}

impl Default for Config {
    fn default() -> Self {
        Config {
            hotkey: None,
            excluded_apps: Vec::new(),
            max_items: None,
            retention_days: None,
            sensitive_ttl_minutes: None,
            ocr_enabled: true,
            expander_enabled: false,
            ai_base_url: String::new(),
            ai_model: String::new(),
            backup_dir: None,
            backup_interval_hours: None,
        }
    }
}

/// In-memory settings plus the file they persist to. Wrapped in a mutex so the
/// clipboard watcher can read the live exclusion list while the UI edits it.
pub struct Settings {
    path: PathBuf,
    inner: Mutex<Config>,
}

impl Settings {
    /// Load from `dir/config.json`, falling back to defaults if the file is
    /// missing or unreadable (a corrupt file must not stop the app from
    /// starting — it's re-created on the next save).
    pub fn load(dir: &Path) -> Self {
        let path = dir.join("config.json");
        let inner = match std::fs::read_to_string(&path) {
            Ok(text) => serde_json::from_str(&text).unwrap_or_else(|e| {
                eprintln!("[movo] config.json unreadable ({e}); using defaults");
                Config::default()
            }),
            Err(_) => Config::default(),
        };
        Settings {
            path,
            inner: Mutex::new(inner),
        }
    }

    pub fn get(&self) -> Config {
        self.inner.lock().expect("settings mutex poisoned").clone()
    }

    /// Replace the config and persist it to disk.
    pub fn set(&self, config: Config) -> std::io::Result<()> {
        let text = serde_json::to_string_pretty(&config).expect("Config serialises");
        std::fs::write(&self.path, text)?;
        *self.inner.lock().expect("settings mutex poisoned") = config;
        Ok(())
    }

    /// True if `app` matches a user-configured exclusion (built-in defaults are
    /// checked separately by `movo_clipboard::is_excluded_source`).
    pub fn is_user_excluded(&self, app: &str) -> bool {
        let a = app.to_lowercase();
        self.inner
            .lock()
            .expect("settings mutex poisoned")
            .excluded_apps
            .iter()
            .any(|kw| !kw.is_empty() && a.contains(&kw.to_lowercase()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrips_and_matches_user_exclusions() {
        let dir = std::env::temp_dir().join(format!("movo-cfg-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let s = Settings::load(&dir);
        assert!(s.get().hotkey.is_none());

        s.set(Config {
            hotkey: Some("CommandOrControl+Alt+H".into()),
            excluded_apps: vec!["MySecretApp".into()],
            ..Config::default()
        })
        .unwrap();

        // Persisted: a fresh load sees the same values.
        let reloaded = Settings::load(&dir);
        assert_eq!(
            reloaded.get().hotkey.as_deref(),
            Some("CommandOrControl+Alt+H")
        );
        assert!(reloaded.is_user_excluded("mysecretapp.exe"));
        assert!(!reloaded.is_user_excluded("chrome.exe"));

        std::fs::remove_dir_all(&dir).ok();
    }
}
