//! Encrypted backups: history and snippets written as one password-encrypted
//! file into a folder the user picks, typically one that OneDrive, iCloud
//! Drive or Dropbox already syncs. No server of our own.
//!
//! The file is the same rows device sync exchanges, so restoring is a merge:
//! newer local edits win, nothing is duplicated, and restoring twice is
//! harmless. Sensitive items are left out, as they are from sync. The password
//! is kept in the OS keychain so scheduled backups can run; without it a
//! backup cannot be opened.

use std::path::{Path, PathBuf};

use movo_store::{Store, SyncRow};
use serde::{Deserialize, Serialize};

const KEY_SERVICE: &str = "Movo";
const KEY_USER: &str = "backup-password";
const FILE_PREFIX: &str = "movo-backup-";
const FILE_EXT: &str = ".movobak";
/// Backups kept in the folder; older ones are removed after each new one.
const KEEP: usize = 10;
pub const MIN_PASSWORD: usize = 8;

/// Errors the UI turns into a message.
pub const ERR_NO_DIR: &str = "backup_no_dir";
pub const ERR_NO_PASSWORD: &str = "backup_no_password";
pub const ERR_WRONG_PASSWORD: &str = "backup_wrong_password";

#[derive(Serialize, Deserialize)]
struct BackupFile {
    v: u8,
    created_at: i64,
    rows: Vec<SyncRow>,
}

fn entry() -> Result<keyring::Entry, String> {
    keyring::Entry::new(KEY_SERVICE, KEY_USER).map_err(|e| e.to_string())
}

pub fn set_password(password: &str) -> Result<(), String> {
    if password.chars().count() < MIN_PASSWORD {
        return Err("password too short".into());
    }
    entry()?.set_password(password).map_err(|e| e.to_string())
}

pub fn password() -> Option<String> {
    entry().ok()?.get_password().ok()
}

/// `movo-backup-20261215-140500.movobak` (UTC), so names sort by time.
fn file_name(now_ms: i64) -> String {
    let secs = now_ms.div_euclid(1000);
    let (days, rem) = (secs.div_euclid(86_400), secs.rem_euclid(86_400));
    // Civil date from days since 1970-01-01 (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!(
        "{FILE_PREFIX}{y:04}{m:02}{d:02}-{:02}{:02}{:02}{FILE_EXT}",
        rem / 3600,
        rem % 3600 / 60,
        rem % 60
    )
}

fn backups_in(dir: &Path) -> Vec<PathBuf> {
    let mut files: Vec<PathBuf> = std::fs::read_dir(dir)
        .map(|rd| {
            rd.filter_map(|e| e.ok().map(|e| e.path()))
                .filter(|p| {
                    p.file_name()
                        .and_then(|n| n.to_str())
                        .is_some_and(|n| n.starts_with(FILE_PREFIX) && n.ends_with(FILE_EXT))
                })
                .collect()
        })
        .unwrap_or_default();
    files.sort();
    files
}

/// Write a backup of `store` into `dir`, then keep only the newest [`KEEP`].
/// Returns the new file's path.
pub fn write(store: &Store, dir: &str, password: &str, now_ms: i64) -> Result<PathBuf, String> {
    let dir = Path::new(dir);
    if !dir.is_dir() {
        return Err(ERR_NO_DIR.into());
    }
    let rows = store
        .changes_since(None)
        .map_err(|e| e.to_string())?
        .into_iter()
        .filter(|r| !r.is_deleted && !r.is_sensitive)
        .collect();
    let plain = bincode::serialize(&BackupFile { v: 1, created_at: now_ms, rows }).map_err(|e| e.to_string())?;
    let sealed = movo_crypto::seal_with_password(password, &plain).map_err(|e| e.to_string())?;
    let path = dir.join(file_name(now_ms));
    // Write beside it first so a sync client never uploads half a file.
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, sealed).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &path).map_err(|e| e.to_string())?;
    let files = backups_in(dir);
    for old in files.iter().take(files.len().saturating_sub(KEEP)) {
        let _ = std::fs::remove_file(old);
    }
    Ok(path)
}

/// Merge a backup file into `store`. Returns how many items it added or
/// updated (0 when everything in it is already here).
pub fn restore(store: &Store, path: &str, password: &str) -> Result<usize, String> {
    let data = std::fs::read(path).map_err(|e| e.to_string())?;
    let plain = movo_crypto::open_with_password(password, &data).map_err(|_| ERR_WRONG_PASSWORD.to_string())?;
    let file: BackupFile = bincode::deserialize(&plain).map_err(|e| e.to_string())?;
    if file.v != 1 {
        return Err(format!("unsupported backup version {}", file.v));
    }
    let mut changed = 0;
    for row in &file.rows {
        if store.merge(row).map_err(|e| e.to_string())? {
            changed += 1;
        }
    }
    Ok(changed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use movo_clipboard::ClipItem;

    fn tmp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("movo-backup-test-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn names_sort_by_time() {
        assert_eq!(file_name(0), "movo-backup-19700101-000000.movobak");
        assert_eq!(file_name(1_797_343_509_000), "movo-backup-20261215-140509.movobak");
    }

    #[test]
    fn backup_restores_into_an_empty_store_without_secrets() {
        let dir = tmp_dir("roundtrip");
        let src = Store::open(dir.join("src.db")).unwrap();
        src.insert(&ClipItem::from_text("meeting notes").unwrap(), None, false, "").unwrap();
        src.insert(&ClipItem::from_text("sk-live-abcdef").unwrap(), None, true, "key").unwrap();
        let path = write(&src, dir.to_str().unwrap(), "long password", 1_000).unwrap();

        let dst = Store::open(dir.join("dst.db")).unwrap();
        assert_eq!(restore(&dst, path.to_str().unwrap(), "wrong password").unwrap_err(), ERR_WRONG_PASSWORD);
        assert_eq!(restore(&dst, path.to_str().unwrap(), "long password").unwrap(), 1);
        let items = dst.list(10).unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].plain_text.as_deref(), Some("meeting notes"));
        // Restoring again changes nothing.
        assert_eq!(restore(&dst, path.to_str().unwrap(), "long password").unwrap(), 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn keeps_only_the_newest_backups() {
        let dir = tmp_dir("keep");
        let store = Store::open(dir.join("s.db")).unwrap();
        for i in 0..(KEEP as i64 + 3) {
            write(&store, dir.to_str().unwrap(), "long password", i * 1000).unwrap();
        }
        let files = backups_in(&dir);
        assert_eq!(files.len(), KEEP);
        assert!(files[0].ends_with(file_name(3000)));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn missing_folder_is_reported() {
        let store = Store::open(tmp_dir("missing").join("s.db")).unwrap();
        assert_eq!(write(&store, "Z:/no/such/folder", "long password", 0).unwrap_err(), ERR_NO_DIR);
    }
}
