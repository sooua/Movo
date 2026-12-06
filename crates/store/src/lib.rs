//! Local-first history store: SQLite persistence with content-hash dedup.
//!
//! Schema is intentionally minimal for the local MVP (phases 1-2). Sync and
//! encryption columns are added when those phases land, via [`migrate`].

use std::{
    path::Path,
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};

use anyhow::{bail, Result};
use movo_clipboard::{classify, ClipItem, Sensitivity};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

/// Version tag on the sync envelope ([`SyncRow`]). Bump only on a
/// wire-incompatible change; [`Store::merge`] rejects unknown versions. The
/// hedge from the phase-5 design: keeps a future CRDT migration possible.
pub const SYNC_VERSION: u8 = 1;

/// Grace window before a soft-deleted tombstone is eligible for hard-delete in
/// [`Store::prune`]. Keeps deletions around long enough to sync to peers that
/// were offline. ponytail: fixed 7 days; if a device is offline longer, a
/// deleted item may resurrect from it — bump this or track per-peer sync state.
pub const TOMBSTONE_GRACE_MS: i64 = 7 * 86_400_000;

/// Constraints for a history query. Empty strings and `favorites_only == false`
/// mean "no constraint". Callers apply this before `LIMIT`, so choosing
/// "image" cannot hide an older image behind a page of newer text.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct HistoryScope {
    pub kind: String,
    pub secret_kind: String,
    pub favorites_only: bool,
}

impl HistoryScope {
    /// Maps the overlay's filter chip. Unknown values search everything.
    pub fn from_filter(filter: &str) -> Self {
        match filter {
            "text" | "url" | "image" | "files" => Self {
                kind: filter.to_string(),
                ..Self::default()
            },
            "key" | "password" => Self {
                secret_kind: filter.to_string(),
                ..Self::default()
            },
            "favorite" => Self {
                favorites_only: true,
                ..Self::default()
            },
            _ => Self::default(),
        }
    }
}

/// A history row as sent to the frontend. Blobs (image bytes) are fetched
/// separately via [`Store::image_png`] so the list stays light.
#[derive(Debug, Clone, Serialize)]
pub struct Record {
    pub id: String,
    pub content_hash: String,
    pub kind: String,
    pub preview_text: String,
    pub plain_text: Option<String>,
    pub has_image: bool,
    /// Whether this item carries an HTML payload for formatted paste-back.
    pub has_html: bool,
    pub source_app: Option<String>,
    pub is_favorite: bool,
    pub is_pinned: bool,
    pub is_sensitive: bool,
    /// "key" (token/API key), "password" (high-entropy), or "" (not sensitive).
    pub secret_kind: String,
    pub created_at: i64,
    pub updated_at: i64,
}

/// A paired device on the allowlist (phase 5). `recipient` is the device's age
/// X25519 public key (`age1…`) that the group key is wrapped to; `endpoint_id`
/// is its durable iroh node id (dialed for sync); `name` is a UI label.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeviceRow {
    pub recipient: String,
    pub name: String,
    pub endpoint_id: String,
    pub added_at: i64,
}

/// A full row + content as exchanged between devices for sync (phase 5). The
/// `hlc` field carries the Last-Write-Wins ordering token; everything else is
/// the plaintext payload the sync layer encrypts before it leaves the device.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SyncRow {
    pub v: u8,
    pub id: String,
    pub content_hash: String,
    pub kind: String,
    pub preview_text: String,
    pub plain_text: Option<String>,
    pub image_png: Option<Vec<u8>>,
    #[serde(default)]
    pub html: Option<String>,
    pub source_app: Option<String>,
    pub is_favorite: bool,
    #[serde(default)]
    pub is_pinned: bool,
    pub is_sensitive: bool,
    #[serde(default)]
    pub secret_kind: String,
    pub is_deleted: bool,
    pub created_at: i64,
    pub hlc: String,
}

/// What a paste should write. Image is chosen ahead of plain text so words
/// recognized in a screenshot do not replace the picture.
#[derive(Debug, PartialEq, Eq)]
pub enum PastePlan {
    Files(Vec<String>),
    Html { html: String, plain: String },
    Text(String),
    Image(Vec<u8>),
}

pub struct Store {
    conn: Mutex<Connection>,
    /// Hybrid Logical Clock, advanced on every local mutation. Locked
    /// independently of `conn`; always lock the clock *before* `conn` (a few
    /// mutation paths stamp then write) so the order can never cycle.
    clock: Mutex<Hlc>,
    device_id: String,
}

impl Store {
    pub fn open(path: impl AsRef<Path>) -> Result<Self> {
        let conn = Connection::open(path)?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "foreign_keys", "ON")?;
        let device_id = migrate(&conn)?;
        let device = device_u32(&device_id);
        // Seed the clock past the newest stamp on disk so it stays monotonic
        // across restarts (and past wall-clock now for a fresh db).
        let newest: Option<String> = conn
            .query_row("SELECT max(hlc) FROM clipboard_items", [], |r| r.get(0))
            .optional()?
            .flatten();
        let disk_wall = newest.as_deref().and_then(parse_wall).unwrap_or(0);
        let disk_counter = newest
            .as_deref()
            .and_then(parse_counter)
            .filter(|_| disk_wall >= now_ms() as u64)
            .unwrap_or(0);
        let clock = Hlc {
            wall: disk_wall.max(now_ms() as u64),
            counter: disk_counter,
            device,
        };
        Ok(Store {
            conn: Mutex::new(conn),
            clock: Mutex::new(clock),
            device_id,
        })
    }

    /// This device's stable id (persisted in `sync_meta`), used for HLC
    /// tie-breaking and as the origin of locally-created rows.
    pub fn device_id(&self) -> &str {
        &self.device_id
    }

    /// Advance the clock for a local event and return the fresh HLC token.
    fn stamp(&self) -> String {
        self.clock.lock().expect("clock mutex poisoned").tick()
    }

    /// Insert an item, deduping by (content_hash, kind). If it already exists
    /// (and is not deleted), the existing row is bumped to the top instead of
    /// creating a duplicate. Returns the resulting record.
    pub fn insert(
        &self,
        item: &ClipItem,
        source_app: Option<&str>,
        is_sensitive: bool,
        secret_kind: &str,
    ) -> Result<Record> {
        let hash = item.content_hash();
        let kind = item.kind().as_str();
        let now = now_ms();
        let hlc = self.stamp();
        let conn = self.conn.lock().expect("store mutex poisoned");

        let existing: Option<String> = conn
            .query_row(
                "SELECT id FROM clipboard_items \
                 WHERE content_hash = ?1 AND kind = ?2 AND is_deleted = 0",
                params![hash, kind],
                |r| r.get(0),
            )
            .optional()?;

        if let Some(id) = existing {
            conn.execute(
                "UPDATE clipboard_items SET updated_at = ?1, last_used_at = ?1, hlc = ?3 \
                 WHERE id = ?2",
                params![now, id, hlc],
            )?;
            return fetch(&conn, &id);
        }

        let id = uuid::Uuid::new_v4().to_string();
        conn.execute(
            "INSERT INTO clipboard_items \
             (id, content_hash, kind, preview_text, source_app, is_sensitive, secret_kind, created_at, updated_at, last_used_at, hlc) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8, ?8, ?9)",
            params![id, hash, kind, item.preview(), source_app, is_sensitive, secret_kind, now, hlc],
        )?;
        let image = match item {
            ClipItem::Image { png, .. } => Some(png.as_slice()),
            _ => None,
        };
        // Files store their newline-joined paths in the plain-text column, so
        // they paste back and search on full paths.
        let files_joined = item.files_joined();
        let plain: Option<&str> = files_joined.as_deref().or_else(|| item.plain_text());
        conn.execute(
            "INSERT INTO clipboard_content (item_id, plain_text, image_png, html) \
             VALUES (?1, ?2, ?3, ?4)",
            params![id, plain, image, item.html()],
        )?;
        conn.execute(
            "INSERT INTO clipboard_fts (item_id, body) VALUES (?1, ?2)",
            params![id, fts_body(item.preview(), plain)],
        )?;
        fetch(&conn, &id)
    }

    /// Full-text search over preview + text payloads (FTS5). Falls back to
    /// [`list`] when `query` has no searchable tokens. Favorites float, then
    /// most-recent-first — same ordering as [`list`].
    pub fn search(&self, query: &str, limit: u32) -> Result<Vec<Record>> {
        self.search_scoped(query, limit, &HistoryScope::default())
    }

    /// [`search`] with a kind, secret, or favorite constraint applied before
    /// the row limit.
    pub fn search_scoped(
        &self,
        query: &str,
        limit: u32,
        scope: &HistoryScope,
    ) -> Result<Vec<Record>> {
        let Some(match_query) = fts_query(query) else {
            return self.list_scoped(limit, scope);
        };
        let fav: i32 = if scope.favorites_only { 1 } else { 0 };
        let conn = self.conn.lock().expect("store mutex poisoned");
        let mut stmt = conn.prepare(
            "SELECT i.id, i.content_hash, i.kind, i.preview_text, c.plain_text, \
                    c.image_png IS NOT NULL, i.source_app, i.is_favorite, i.is_pinned, i.is_sensitive, \
                    i.created_at, i.updated_at, i.secret_kind, c.html IS NOT NULL \
             FROM clipboard_fts f \
             JOIN clipboard_items i ON i.id = f.item_id \
             JOIN clipboard_content c ON c.item_id = i.id \
             WHERE f.body MATCH ?1 AND i.is_deleted = 0 \
               AND (?2 = '' OR i.kind = ?2) \
               AND (?3 = '' OR i.secret_kind = ?3) \
               AND (?4 = 0 OR i.is_favorite = 1) \
             ORDER BY i.is_pinned DESC, i.is_favorite DESC, i.updated_at DESC LIMIT ?5",
        )?;
        let rows = stmt
            .query_map(
                params![match_query, scope.kind, scope.secret_kind, fav, limit],
                row_to_record,
            )?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    /// [`search_scoped`] plus whether a row exists past `limit`. The extra row
    /// is not returned.
    pub fn search_page(
        &self,
        query: &str,
        limit: u32,
        scope: &HistoryScope,
    ) -> Result<(Vec<Record>, bool)> {
        let limit = limit.max(1);
        let mut rows = self.search_scoped(query, limit.saturating_add(1), scope)?;
        let truncated = rows.len() > limit as usize;
        rows.truncate(limit as usize);
        Ok((rows, truncated))
    }

    /// Most-recent-first history, favorites floated to the top.
    pub fn list(&self, limit: u32) -> Result<Vec<Record>> {
        self.list_scoped(limit, &HistoryScope::default())
    }

    fn list_scoped(&self, limit: u32, scope: &HistoryScope) -> Result<Vec<Record>> {
        let fav: i32 = if scope.favorites_only { 1 } else { 0 };
        let conn = self.conn.lock().expect("store mutex poisoned");
        let mut stmt = conn.prepare(
            "SELECT i.id, i.content_hash, i.kind, i.preview_text, c.plain_text, \
                    c.image_png IS NOT NULL, i.source_app, i.is_favorite, i.is_pinned, i.is_sensitive, \
                    i.created_at, i.updated_at, i.secret_kind, c.html IS NOT NULL \
             FROM clipboard_items i JOIN clipboard_content c ON c.item_id = i.id \
             WHERE i.is_deleted = 0 \
               AND (?1 = '' OR i.kind = ?1) \
               AND (?2 = '' OR i.secret_kind = ?2) \
               AND (?3 = 0 OR i.is_favorite = 1) \
             ORDER BY i.is_pinned DESC, i.is_favorite DESC, i.updated_at DESC LIMIT ?4",
        )?;
        let rows = stmt
            .query_map(
                params![scope.kind, scope.secret_kind, fav, limit],
                row_to_record,
            )?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    /// Raw PNG bytes for an image item, if any.
    pub fn image_png(&self, id: &str) -> Result<Option<Vec<u8>>> {
        let conn = self.conn.lock().expect("store mutex poisoned");
        let png = conn
            .query_row(
                "SELECT image_png FROM clipboard_content WHERE item_id = ?1",
                params![id],
                |r| r.get::<_, Option<Vec<u8>>>(0),
            )
            .optional()?
            .flatten();
        Ok(png)
    }

    /// Text payload for an item, if any (used to copy back to the clipboard).
    pub fn plain_text(&self, id: &str) -> Result<Option<String>> {
        let conn = self.conn.lock().expect("store mutex poisoned");
        let text = conn
            .query_row(
                "SELECT plain_text FROM clipboard_content WHERE item_id = ?1",
                params![id],
                |r| r.get::<_, Option<String>>(0),
            )
            .optional()?
            .flatten();
        Ok(text)
    }

    /// File paths for a file item (split from the newline-joined plain text),
    /// or `None` if this item isn't a file item. Used to re-offer the file list
    /// on paste-back.
    pub fn files(&self, id: &str) -> Result<Option<Vec<String>>> {
        let conn = self.conn.lock().expect("store mutex poisoned");
        let row: Option<(String, Option<String>)> = conn
            .query_row(
                "SELECT i.kind, c.plain_text FROM clipboard_items i \
                 JOIN clipboard_content c ON c.item_id = i.id WHERE i.id = ?1",
                params![id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        Ok(match row {
            Some((kind, Some(text))) if kind == "files" => {
                Some(text.split('\n').map(str::to_string).collect())
            }
            _ => None,
        })
    }

    /// HTML payload for a rich-text item, if any (for formatted paste-back).
    pub fn html(&self, id: &str) -> Result<Option<String>> {
        let conn = self.conn.lock().expect("store mutex poisoned");
        let html = conn
            .query_row(
                "SELECT html FROM clipboard_content WHERE item_id = ?1",
                params![id],
                |r| r.get::<_, Option<String>>(0),
            )
            .optional()?
            .flatten();
        Ok(html)
    }

    /// Words recognized in an image. Indexed for search and available to a
    /// plain-text paste. Does not change `updated_at`, so a late recognition
    /// does not reorder history. The HLC still advances so sync can ship the
    /// text with the row.
    ///
    /// A private key is not stored as text. A token is stored and the image is
    /// flagged sensitive, the same as a copied secret. `None` means there was
    /// nothing to keep.
    pub fn attach_recognized_text(&self, id: &str, text: &str) -> Result<Option<Record>> {
        let clipped: String = text.trim().chars().take(2000).collect();
        if clipped.is_empty() {
            return Ok(None);
        }
        let (sensitive, secret_kind) = match ClipItem::from_text(&clipped) {
            Some(item) => match classify(&item) {
                Sensitivity::Blocked(_) => return Ok(None),
                Sensitivity::Sensitive(reason) => (
                    true,
                    if reason == "high_entropy" {
                        "password"
                    } else {
                        "key"
                    },
                ),
                Sensitivity::Normal => (false, ""),
            },
            None => return Ok(None),
        };
        // Clock before the connection, matching every other mutation.
        let hlc = self.stamp();
        let conn = self.conn.lock().expect("store mutex poisoned");
        let row: Option<(String, String)> = conn
            .query_row(
                "SELECT kind, preview_text FROM clipboard_items WHERE id = ?1 AND is_deleted = 0",
                params![id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let Some((kind, preview)) = row else {
            bail!("missing item");
        };
        if kind != "image" {
            bail!("not an image");
        }
        conn.execute(
            "UPDATE clipboard_content SET plain_text = ?1 WHERE item_id = ?2",
            params![clipped, id],
        )?;
        if sensitive {
            conn.execute(
                "UPDATE clipboard_items SET is_sensitive = 1, secret_kind = ?1, hlc = ?2 WHERE id = ?3",
                params![secret_kind, hlc, id],
            )?;
        } else {
            conn.execute(
                "UPDATE clipboard_items SET hlc = ?1 WHERE id = ?2",
                params![hlc, id],
            )?;
        }
        conn.execute("DELETE FROM clipboard_fts WHERE item_id = ?1", params![id])?;
        conn.execute(
            "INSERT INTO clipboard_fts (item_id, body) VALUES (?1, ?2)",
            params![id, fts_body(preview, Some(&clipped))],
        )?;
        Ok(Some(fetch(&conn, id)?))
    }

    /// Clipboard payload for one item.
    ///
    /// `plain_only` writes text and nothing else: the stripped HTML, the file
    /// paths, or the words recognized in an image. The default keeps files,
    /// then HTML, then the image, and only then leftover text.
    pub fn paste_plan(&self, id: &str, plain_only: bool) -> Result<PastePlan> {
        let conn = self.conn.lock().expect("store mutex poisoned");
        let row: Option<(String, Option<String>, Option<String>, Option<Vec<u8>>)> = conn
            .query_row(
                "SELECT i.kind, c.plain_text, c.html, c.image_png \
                 FROM clipboard_items i JOIN clipboard_content c ON c.item_id = i.id \
                 WHERE i.id = ?1",
                params![id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()?;
        let Some((kind, plain, html, png)) = row else {
            bail!("missing item");
        };
        if plain_only {
            let text = plain.unwrap_or_default();
            let text = text.trim();
            if text.is_empty() {
                bail!("no plain text");
            }
            return Ok(PastePlan::Text(text.to_string()));
        }
        if kind == "files" {
            if let Some(text) = &plain {
                let files: Vec<String> = text
                    .split('\n')
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .collect();
                if !files.is_empty() {
                    return Ok(PastePlan::Files(files));
                }
            }
        }
        if let Some(html) = html {
            if !html.trim().is_empty() {
                return Ok(PastePlan::Html {
                    html,
                    plain: plain.unwrap_or_default(),
                });
            }
        }
        if let Some(png) = png {
            if !png.is_empty() {
                return Ok(PastePlan::Image(png));
            }
        }
        if let Some(text) = plain {
            if !text.trim().is_empty() {
                return Ok(PastePlan::Text(text));
            }
        }
        bail!("item has no text or image payload")
    }

    /// Soft-delete a single item.
    pub fn delete(&self, id: &str) -> Result<()> {
        let hlc = self.stamp();
        let conn = self.conn.lock().expect("store mutex poisoned");
        conn.execute(
            "UPDATE clipboard_items SET is_deleted = 1, updated_at = ?2, hlc = ?3 WHERE id = ?1",
            params![id, now_ms(), hlc],
        )?;
        Ok(())
    }

    /// Toggle favorite flag; returns the new value.
    pub fn toggle_favorite(&self, id: &str) -> Result<bool> {
        let hlc = self.stamp();
        let conn = self.conn.lock().expect("store mutex poisoned");
        conn.execute(
            "UPDATE clipboard_items \
             SET is_favorite = 1 - is_favorite, updated_at = ?2, hlc = ?3 WHERE id = ?1",
            params![id, now_ms(), hlc],
        )?;
        let fav: bool = conn.query_row(
            "SELECT is_favorite FROM clipboard_items WHERE id = ?1",
            params![id],
            |r| r.get(0),
        )?;
        Ok(fav)
    }

    /// Toggle pinned flag; returns the new value. Pinned items float above
    /// favorites (see the ORDER BY in [`list`]). Syncs like favorite via LWW.
    pub fn toggle_pin(&self, id: &str) -> Result<bool> {
        let hlc = self.stamp();
        let conn = self.conn.lock().expect("store mutex poisoned");
        conn.execute(
            "UPDATE clipboard_items \
             SET is_pinned = 1 - is_pinned, updated_at = ?2, hlc = ?3 WHERE id = ?1",
            params![id, now_ms(), hlc],
        )?;
        let pinned: bool = conn.query_row(
            "SELECT is_pinned FROM clipboard_items WHERE id = ?1",
            params![id],
            |r| r.get(0),
        )?;
        Ok(pinned)
    }

    /// Enforce the retention policy by hard-deleting rows (freeing disk, unlike
    /// [`delete`]'s soft-delete). Favorites and pinned items (snippets) are
    /// always kept and never counted against `max_items`. Returns the number of
    /// rows removed. Cheap to call
    /// after every insert: no-ops when nothing exceeds the limits.
    ///
    /// Removed: soft-deleted tombstones older than [`TOMBSTONE_GRACE_MS`] (recent
    /// ones are kept so a deletion still propagates to peers that haven't synced
    /// yet); non-favorite items older than `retention_days`; and non-favorite
    /// items beyond the newest `max_items`.
    pub fn prune(&self, max_items: Option<u32>, retention_days: Option<u32>) -> Result<usize> {
        let conn = self.conn.lock().expect("store mutex poisoned");
        // Keep fresh tombstones: hard-deleting one before every device has seen
        // it lets a peer that still holds the row resurrect it on next sync.
        let tombstone_cutoff = now_ms() - TOMBSTONE_GRACE_MS;
        let mut ids = collect_ids(
            &conn,
            "SELECT id FROM clipboard_items WHERE is_deleted = 1 AND updated_at < ?1",
            params![tombstone_cutoff],
        )?;
        if let Some(days) = retention_days {
            let cutoff = now_ms() - (days as i64) * 86_400_000;
            ids.extend(collect_ids(
                &conn,
                "SELECT id FROM clipboard_items \
                 WHERE is_favorite = 0 AND is_pinned = 0 AND is_deleted = 0 AND created_at < ?1",
                params![cutoff],
            )?);
        }
        if let Some(max) = max_items {
            // LIMIT -1 = unbounded; OFFSET skips the newest `max` kept rows.
            ids.extend(collect_ids(
                &conn,
                "SELECT id FROM clipboard_items \
                 WHERE is_favorite = 0 AND is_pinned = 0 AND is_deleted = 0 \
                 ORDER BY updated_at DESC LIMIT -1 OFFSET ?1",
                params![max],
            )?);
        }
        hard_delete(&conn, &ids)
    }

    /// Hard-delete items created before `cutoff_ms` (a "clear older than X"
    /// action). Favorites survive when `keep_favorites` is set; pinned items
    /// (snippets) always survive. Returns the number of rows removed.
    pub fn clear_before(&self, cutoff_ms: i64, keep_favorites: bool) -> Result<usize> {
        let conn = self.conn.lock().expect("store mutex poisoned");
        let sql = if keep_favorites {
            "SELECT id FROM clipboard_items \
             WHERE created_at < ?1 AND is_favorite = 0 AND is_pinned = 0"
        } else {
            "SELECT id FROM clipboard_items WHERE created_at < ?1 AND is_pinned = 0"
        };
        let ids = collect_ids(&conn, sql, params![cutoff_ms])?;
        hard_delete(&conn, &ids)
    }

    /// Wipe history. With `keep_favorites`, favorited rows and pinned snippets
    /// survive (same exemption as [`prune`] and [`clear_before`]); otherwise
    /// everything goes. Returns the number of rows removed.
    pub fn clear(&self, keep_favorites: bool) -> Result<usize> {
        let conn = self.conn.lock().expect("store mutex poisoned");
        let sql = if keep_favorites {
            "SELECT id FROM clipboard_items WHERE is_favorite = 0 AND is_pinned = 0"
        } else {
            "SELECT id FROM clipboard_items"
        };
        let ids = collect_ids(&conn, sql, params![])?;
        hard_delete(&conn, &ids)
    }

    /// Undo a soft-delete. The FTS row is left in place by [`delete`], so the
    /// item becomes searchable again. Returns whether a tombstone was restored.
    pub fn restore(&self, id: &str) -> Result<bool> {
        let hlc = self.stamp();
        let conn = self.conn.lock().expect("store mutex poisoned");
        let n = conn.execute(
            "UPDATE clipboard_items SET is_deleted = 0, updated_at = ?2, hlc = ?3 \
             WHERE id = ?1 AND is_deleted = 1",
            params![id, now_ms(), hlc],
        )?;
        Ok(n > 0)
    }

    /// Set the pinned flag to an absolute value. Unlike [`toggle_pin`], repeating
    /// the same value does not flip the row — snippet creation uses this so a
    /// double submit cannot unpin the snippet it just created.
    pub fn set_pinned(&self, id: &str, pinned: bool) -> Result<()> {
        let hlc = self.stamp();
        let conn = self.conn.lock().expect("store mutex poisoned");
        conn.execute(
            "UPDATE clipboard_items SET is_pinned = ?2, updated_at = ?3, hlc = ?4 WHERE id = ?1",
            params![id, pinned, now_ms(), hlc],
        )?;
        Ok(())
    }

    /// Every row whose HLC is strictly greater than `cursor` (all rows when
    /// `None`), oldest-first, as [`SyncRow`] envelopes ready for the sync layer
    /// to encrypt and push. Includes soft-deleted tombstones so removals
    /// propagate.
    pub fn changes_since(&self, cursor: Option<&str>) -> Result<Vec<SyncRow>> {
        let conn = self.conn.lock().expect("store mutex poisoned");
        let cur = cursor.unwrap_or("");
        let mut stmt = conn.prepare(
            "SELECT i.id, i.content_hash, i.kind, i.preview_text, c.plain_text, c.image_png, \
                    i.source_app, i.is_favorite, i.is_sensitive, i.is_deleted, i.created_at, i.hlc, \
                    i.secret_kind, i.is_pinned, c.html \
             FROM clipboard_items i JOIN clipboard_content c ON c.item_id = i.id \
             WHERE i.hlc > ?1 ORDER BY i.hlc ASC",
        )?;
        let rows = stmt
            .query_map(params![cur], |r| {
                Ok(SyncRow {
                    v: SYNC_VERSION,
                    id: r.get(0)?,
                    content_hash: r.get(1)?,
                    kind: r.get(2)?,
                    preview_text: r.get(3)?,
                    plain_text: r.get(4)?,
                    image_png: r.get(5)?,
                    source_app: r.get(6)?,
                    is_favorite: r.get(7)?,
                    is_sensitive: r.get(8)?,
                    is_deleted: r.get(9)?,
                    created_at: r.get(10)?,
                    hlc: r.get(11)?,
                    secret_kind: r.get(12)?,
                    is_pinned: r.get(13)?,
                    html: r.get(14)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    /// Merge a remote [`SyncRow`] with Last-Write-Wins by HLC. A row we have not
    /// seen is inserted whole; a row we already hold is overwritten only when
    /// the remote HLC is strictly greater (favorite/delete state + hlc).
    /// Returns whether local state changed.
    ///
    /// ponytail: cross-device content dedup is intentionally skipped — ids are
    /// per-device, so the same text copied on two devices yields two rows. Add
    /// content-hash coalescing here only if duplicates prove annoying.
    pub fn merge(&self, row: &SyncRow) -> Result<bool> {
        if row.v != SYNC_VERSION {
            bail!("unsupported sync envelope version {}", row.v);
        }
        // Keep the local clock at or ahead of anything we observe from a peer.
        if let Some(w) = parse_wall(&row.hlc) {
            self.clock.lock().expect("clock mutex poisoned").observe(w);
        }
        // Secrets stay on the device that captured them. A peer must not be able
        // to insert one (or to echo one back and clobber local favorite/delete
        // state). Callers that push changes also skip these rows entirely.
        if row.is_sensitive {
            return Ok(false);
        }
        let conn = self.conn.lock().expect("store mutex poisoned");
        let local: Option<String> = conn
            .query_row(
                "SELECT hlc FROM clipboard_items WHERE id = ?1",
                params![row.id],
                |r| r.get(0),
            )
            .optional()?;
        match local {
            Some(local_hlc) if local_hlc >= row.hlc => Ok(false),
            Some(_) => {
                let updated = parse_wall(&row.hlc).unwrap_or(0) as i64;
                conn.execute(
                    "UPDATE clipboard_items \
                     SET is_favorite = ?2, is_pinned = ?6, is_deleted = ?3, updated_at = ?4, hlc = ?5 \
                     WHERE id = ?1",
                    params![row.id, row.is_favorite, row.is_deleted, updated, row.hlc, row.is_pinned],
                )?;
                // Recognition can finish after the image was already synced.
                // Fill text only when this device has none, then reindex.
                if let Some(text) = row.plain_text.as_deref().map(str::trim).filter(|t| !t.is_empty())
                {
                    let current: Option<String> = conn
                        .query_row(
                            "SELECT plain_text FROM clipboard_content WHERE item_id = ?1",
                            params![row.id],
                            |r| r.get(0),
                        )
                        .optional()?
                        .flatten();
                    if current.as_deref().unwrap_or("").trim().is_empty() {
                        conn.execute(
                            "UPDATE clipboard_content SET plain_text = ?1 WHERE item_id = ?2",
                            params![text, row.id],
                        )?;
                        conn.execute(
                            "DELETE FROM clipboard_fts WHERE item_id = ?1",
                            params![row.id],
                        )?;
                        conn.execute(
                            "INSERT INTO clipboard_fts (item_id, body) VALUES (?1, ?2)",
                            params![row.id, fts_body(row.preview_text.clone(), Some(text))],
                        )?;
                    }
                }
                Ok(true)
            }
            None => {
                let created = row.created_at;
                conn.execute(
                    "INSERT INTO clipboard_items \
                     (id, content_hash, kind, preview_text, source_app, is_favorite, \
                      is_sensitive, secret_kind, is_deleted, created_at, updated_at, hlc, is_pinned) \
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10, ?11, ?12)",
                    params![
                        row.id,
                        row.content_hash,
                        row.kind,
                        row.preview_text,
                        row.source_app,
                        row.is_favorite,
                        row.is_sensitive,
                        row.secret_kind,
                        row.is_deleted,
                        created,
                        row.hlc,
                        row.is_pinned,
                    ],
                )?;
                conn.execute(
                    "INSERT INTO clipboard_content (item_id, plain_text, image_png, html) \
                     VALUES (?1, ?2, ?3, ?4)",
                    params![row.id, row.plain_text, row.image_png, row.html],
                )?;
                conn.execute(
                    "INSERT INTO clipboard_fts (item_id, body) VALUES (?1, ?2)",
                    params![
                        row.id,
                        fts_body(row.preview_text.clone(), row.plain_text.as_deref())
                    ],
                )?;
                Ok(true)
            }
        }
    }

    /// Read a `sync_meta` value by key. Generic persistence for phase-5 pairing
    /// state (device identity secret, group key, epoch) that the crypto/desktop
    /// layers own — the store stays crypto-agnostic and just keeps the bytes.
    pub fn meta_get(&self, key: &str) -> Result<Option<String>> {
        let conn = self.conn.lock().expect("store mutex poisoned");
        let v = conn
            .query_row(
                "SELECT value FROM sync_meta WHERE key = ?1",
                params![key],
                |r| r.get(0),
            )
            .optional()?;
        Ok(v)
    }

    /// Upsert a `sync_meta` value.
    pub fn meta_set(&self, key: &str, value: &str) -> Result<()> {
        let conn = self.conn.lock().expect("store mutex poisoned");
        conn.execute(
            "INSERT INTO sync_meta (key, value) VALUES (?1, ?2) \
             ON CONFLICT(key) DO UPDATE SET value = ?2",
            params![key, value],
        )?;
        Ok(())
    }

    /// Add (or refresh) a device on the allowlist. Keyed by its `recipient`
    /// public key, so re-pairing the same device just updates its label and
    /// iroh node id.
    pub fn add_device(&self, recipient: &str, name: &str, endpoint_id: &str) -> Result<()> {
        let conn = self.conn.lock().expect("store mutex poisoned");
        conn.execute(
            "INSERT INTO devices (recipient, name, endpoint_id, added_at) VALUES (?1, ?2, ?3, ?4) \
             ON CONFLICT(recipient) DO UPDATE SET name = ?2, endpoint_id = ?3",
            params![recipient, name, endpoint_id, now_ms()],
        )?;
        Ok(())
    }

    /// Revoke a device. The caller rotates the group key afterwards so the
    /// removed recipient can no longer unwrap it (see the desktop `remove_device`
    /// command). Returns whether a row was actually removed.
    pub fn remove_device(&self, recipient: &str) -> Result<bool> {
        let conn = self.conn.lock().expect("store mutex poisoned");
        let n = conn.execute("DELETE FROM devices WHERE recipient = ?1", params![recipient])?;
        Ok(n > 0)
    }

    /// The age recipient of the allowlisted device with this iroh node id, if
    /// any. Used to wrap a rotated group key to the peer we're syncing with.
    pub fn device_recipient(&self, endpoint_id: &str) -> Result<Option<String>> {
        let conn = self.conn.lock().expect("store mutex poisoned");
        let r = conn
            .query_row(
                "SELECT recipient FROM devices WHERE endpoint_id = ?1",
                params![endpoint_id],
                |r| r.get(0),
            )
            .optional()?;
        Ok(r)
    }

    /// The device allowlist, oldest-first.
    pub fn list_devices(&self) -> Result<Vec<DeviceRow>> {
        let conn = self.conn.lock().expect("store mutex poisoned");
        let mut stmt = conn.prepare(
            "SELECT recipient, name, endpoint_id, added_at FROM devices ORDER BY added_at ASC",
        )?;
        let rows = stmt
            .query_map([], |r| {
                Ok(DeviceRow {
                    recipient: r.get(0)?,
                    name: r.get(1)?,
                    endpoint_id: r.get(2)?,
                    added_at: r.get(3)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }
}

/// Collect the `id` column of a query into a Vec.
fn collect_ids(
    conn: &Connection,
    sql: &str,
    params: &[&dyn rusqlite::ToSql],
) -> Result<Vec<String>> {
    let mut stmt = conn.prepare(sql)?;
    let ids = stmt
        .query_map(params, |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(ids)
}

/// Hard-delete items by id (content cascades via FK; FTS has no FK so it is
/// cleaned explicitly). Duplicate ids are harmless — a second delete no-ops.
fn hard_delete(conn: &Connection, ids: &[String]) -> Result<usize> {
    let mut removed = 0;
    for id in ids {
        let n = conn.execute("DELETE FROM clipboard_items WHERE id = ?1", params![id])?;
        conn.execute("DELETE FROM clipboard_fts WHERE item_id = ?1", params![id])?;
        removed += n;
    }
    Ok(removed)
}

/// Runs schema setup and returns this device's stable id (created on first
/// open, persisted in `sync_meta`).
fn migrate(conn: &Connection) -> Result<String> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS clipboard_items (
            id            TEXT PRIMARY KEY,
            content_hash  TEXT NOT NULL,
            kind          TEXT NOT NULL,
            preview_text  TEXT NOT NULL,
            source_app    TEXT,
            is_favorite   INTEGER NOT NULL DEFAULT 0,
            is_pinned     INTEGER NOT NULL DEFAULT 0,
            is_sensitive  INTEGER NOT NULL DEFAULT 0,
            secret_kind   TEXT NOT NULL DEFAULT '',
            is_deleted    INTEGER NOT NULL DEFAULT 0,
            created_at    INTEGER NOT NULL,
            updated_at    INTEGER NOT NULL,
            last_used_at  INTEGER,
            hlc           TEXT NOT NULL DEFAULT ''
        );
        CREATE TABLE IF NOT EXISTS clipboard_content (
            item_id    TEXT PRIMARY KEY,
            plain_text TEXT,
            image_png  BLOB,
            html       TEXT,
            FOREIGN KEY(item_id) REFERENCES clipboard_items(id) ON DELETE CASCADE
        );
        CREATE TABLE IF NOT EXISTS sync_meta (
            key   TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS devices (
            recipient   TEXT PRIMARY KEY,
            name        TEXT NOT NULL,
            endpoint_id TEXT NOT NULL DEFAULT '',
            added_at    INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_items_active
            ON clipboard_items(is_deleted, is_favorite, updated_at);
        CREATE INDEX IF NOT EXISTS idx_items_hash
            ON clipboard_items(content_hash, kind);",
    )?;
    // Pre-existing dbs get columns added; duplicate-column errors on fresh dbs
    // are expected and ignored.
    let _ = conn.execute(
        "ALTER TABLE clipboard_items ADD COLUMN is_sensitive INTEGER NOT NULL DEFAULT 0",
        [],
    );
    let _ = conn.execute(
        "ALTER TABLE clipboard_items ADD COLUMN hlc TEXT NOT NULL DEFAULT ''",
        [],
    );
    let _ = conn.execute(
        "ALTER TABLE clipboard_items ADD COLUMN secret_kind TEXT NOT NULL DEFAULT ''",
        [],
    );
    let _ = conn.execute(
        "ALTER TABLE clipboard_items ADD COLUMN is_pinned INTEGER NOT NULL DEFAULT 0",
        [],
    );
    // Rich-text sidecar: HTML payload for formatted paste-back (item stays a
    // normal text/url row; this just rides along in the content table).
    let _ = conn.execute("ALTER TABLE clipboard_content ADD COLUMN html TEXT", []);
    // devices predating step 5 lack the iroh node id column.
    let _ = conn.execute(
        "ALTER TABLE devices ADD COLUMN endpoint_id TEXT NOT NULL DEFAULT ''",
        [],
    );
    // Stable device id: create once, reuse forever.
    let device_id: String = match conn
        .query_row(
            "SELECT value FROM sync_meta WHERE key = 'device_id'",
            [],
            |r| r.get(0),
        )
        .optional()?
    {
        Some(id) => id,
        None => {
            let id = uuid::Uuid::new_v4().to_string();
            conn.execute(
                "INSERT INTO sync_meta (key, value) VALUES ('device_id', ?1)",
                params![id],
            )?;
            id
        }
    };
    // Backfill an HLC token for rows predating sync (derived from updated_at so
    // ordering stays sane). counter=0, this device as origin.
    conn.execute(
        "UPDATE clipboard_items SET hlc = printf('%016x%04x%08x', updated_at, 0, ?1) \
         WHERE hlc = ''",
        params![device_u32(&device_id)],
    )?;
    // Index on hlc created here — *after* the ALTER above adds the column, so an
    // upgraded db (created before sync) doesn't fail on a missing column.
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_items_hlc ON clipboard_items(hlc)",
        [],
    )?;
    // Full-text index (FTS5, bundled with rusqlite). Standalone table keyed by
    // item_id; soft-deletes are filtered at query time via a JOIN, so rows are
    // never removed here. unicode61 keeps each CJK run as one token, so a search
    // for a character in the middle of a sentence never matches. We segment CJK
    // into single-character tokens (see [`segment_fts`]) and rebuild when an
    // older index (or a pre-FTS database) is opened.
    conn.execute_batch(
        "CREATE VIRTUAL TABLE IF NOT EXISTS clipboard_fts
            USING fts5(item_id UNINDEXED, body, tokenize = 'unicode61');",
    )?;
    let fts_version: Option<String> = conn
        .query_row(
            "SELECT value FROM sync_meta WHERE key = 'fts_index'",
            [],
            |r| r.get(0),
        )
        .optional()?;
    if fts_version.as_deref() != Some(FTS_INDEX_VERSION) {
        rebuild_fts(conn)?;
        conn.execute(
            "INSERT INTO sync_meta (key, value) VALUES ('fts_index', ?1) \
             ON CONFLICT(key) DO UPDATE SET value = ?1",
            params![FTS_INDEX_VERSION],
        )?;
    }
    Ok(device_id)
}

/// Bump when the indexed text shape changes so existing databases rebuild.
const FTS_INDEX_VERSION: &str = "cjk-chars-v1";

/// Reindex every row with the current [`fts_body`] segmentation.
fn rebuild_fts(conn: &Connection) -> Result<()> {
    conn.execute("DELETE FROM clipboard_fts", [])?;
    let mut stmt = conn.prepare(
        "SELECT i.id, i.preview_text, c.plain_text \
         FROM clipboard_items i JOIN clipboard_content c ON c.item_id = i.id",
    )?;
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<String>>(2)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for (id, preview, plain) in rows {
        conn.execute(
            "INSERT INTO clipboard_fts (item_id, body) VALUES (?1, ?2)",
            params![id, fts_body(preview, plain.as_deref())],
        )?;
    }
    Ok(())
}

/// Hybrid Logical Clock. Emits a lexicographically-sortable hex token
/// `wall(16) || counter(4) || device(8)`, so plain string comparison is the
/// causal LWW order (wall time, then tie-break by counter, then by device).
///
/// ponytail: hand-rolled ~30 lines — HLC is a small, well-understood clock, not
/// crypto. Swap for the `uhlc` crate if NTP-drift bounding ever needs hardening.
struct Hlc {
    wall: u64,
    counter: u16,
    device: u32,
}

impl Hlc {
    fn token(&self) -> String {
        format!("{:016x}{:04x}{:08x}", self.wall, self.counter, self.device)
    }

    /// Advance for a local event and return the fresh token. Same-millisecond
    /// events bump the counter so tokens stay strictly increasing.
    fn tick(&mut self) -> String {
        let now = now_ms() as u64;
        if now > self.wall {
            self.wall = now;
            self.counter = 0;
        } else {
            self.counter = self.counter.wrapping_add(1);
        }
        self.token()
    }

    /// Keep the local clock at or ahead of a wall time observed from a peer.
    fn observe(&mut self, remote_wall: u64) {
        if remote_wall > self.wall {
            self.wall = remote_wall;
            self.counter = 0;
        }
    }
}

/// First 16 hex chars of an HLC token → its wall-clock millis.
fn parse_wall(token: &str) -> Option<u64> {
    u64::from_str_radix(token.get(0..16)?, 16).ok()
}

/// Chars 16..20 of an HLC token → its counter.
fn parse_counter(token: &str) -> Option<u16> {
    u16::from_str_radix(token.get(16..20)?, 16).ok()
}

/// A deterministic 32-bit discriminator from the device uuid, used as the HLC
/// tie-break suffix.
fn device_u32(device_id: &str) -> u32 {
    let hex: String = device_id
        .chars()
        .filter(|c| c.is_ascii_hexdigit())
        .collect();
    u32::from_str_radix(hex.get(0..8).unwrap_or("0"), 16).unwrap_or(0)
}

/// Text indexed for one item: preview plus its text payload (if any), with CJK
/// segmented so a substring in the middle of a sentence is searchable.
fn fts_body(preview: String, plain_text: Option<&str>) -> String {
    let combined = match plain_text {
        Some(t) => format!("{preview} {t}"),
        None => preview,
    };
    segment_fts(&combined)
}

/// True for Han, Kana, and Hangul characters. unicode61 treats a whole run of
/// these as a single token, which makes mid-phrase search miss.
fn is_cjk(c: char) -> bool {
    matches!(
        c,
        '\u{3400}'..='\u{9FFF}'
            | '\u{F900}'..='\u{FAFF}'
            | '\u{3040}'..='\u{30FF}'
            | '\u{AC00}'..='\u{D7AF}'
    )
}

/// Insert spaces around CJK characters so each one is its own FTS token, while
/// leaving Latin words intact (`预算hello` → `预 算 hello`).
fn segment_fts(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut prev_cjk = false;
    for ch in text.chars() {
        let cjk = is_cjk(ch);
        if cjk {
            if !out.is_empty() && !out.ends_with(' ') {
                out.push(' ');
            }
            out.push(ch);
            prev_cjk = true;
        } else {
            if prev_cjk && !ch.is_whitespace() {
                out.push(' ');
            }
            out.push(ch);
            prev_cjk = false;
        }
    }
    out
}

/// Tokens of one user word: CJK characters (punctuation dropped) and alphanumeric
/// runs, in order. Used to build an adjacent phrase rather than a bag of letters.
fn phrase_tokens(token: &str) -> Vec<String> {
    let mut parts = Vec::new();
    let mut latin = String::new();
    let flush = |latin: &mut String, parts: &mut Vec<String>| {
        if !latin.is_empty() {
            parts.push(std::mem::take(latin));
        }
    };
    for ch in token.chars() {
        if is_cjk(ch) {
            flush(&mut latin, &mut parts);
            parts.push(ch.to_string());
        } else if ch.is_alphanumeric() {
            latin.push(ch);
        } else {
            flush(&mut latin, &mut parts);
        }
    }
    flush(&mut latin, &mut parts);
    parts
}

/// Turn raw user input into a safe FTS5 MATCH expression: each whitespace-separated
/// word becomes a quoted prefix term (implicit AND). CJK words become a phrase of
/// single characters so `预算` matches the middle of `明天开会讨论预算` and does
/// not match those characters scattered apart. Returns `None` when nothing
/// searchable remains, so callers fall back to a plain list. Quoting neutralises
/// FTS5 operator syntax so arbitrary input can't produce a query error.
fn fts_query(input: &str) -> Option<String> {
    let terms: Vec<String> = input
        .split_whitespace()
        .map(|tok| tok.replace(['"', '*'], ""))
        .filter(|tok| !tok.is_empty())
        .filter_map(|tok| {
            if tok.chars().any(is_cjk) {
                let phrase = phrase_tokens(&tok);
                if phrase.is_empty() {
                    None
                } else {
                    Some(format!("\"{}\"*", phrase.join(" ")))
                }
            } else {
                Some(format!("\"{tok}\"*"))
            }
        })
        .collect();
    if terms.is_empty() {
        None
    } else {
        Some(terms.join(" "))
    }
}

fn fetch(conn: &Connection, id: &str) -> Result<Record> {
    let rec = conn.query_row(
        "SELECT i.id, i.content_hash, i.kind, i.preview_text, c.plain_text, \
                c.image_png IS NOT NULL, i.source_app, i.is_favorite, i.is_pinned, i.is_sensitive, \
                i.created_at, i.updated_at, i.secret_kind, c.html IS NOT NULL \
         FROM clipboard_items i JOIN clipboard_content c ON c.item_id = i.id \
         WHERE i.id = ?1",
        params![id],
        row_to_record,
    )?;
    Ok(rec)
}

fn row_to_record(r: &rusqlite::Row) -> rusqlite::Result<Record> {
    Ok(Record {
        id: r.get(0)?,
        content_hash: r.get(1)?,
        kind: r.get(2)?,
        preview_text: r.get(3)?,
        plain_text: r.get(4)?,
        has_image: r.get(5)?,
        source_app: r.get(6)?,
        is_favorite: r.get(7)?,
        is_pinned: r.get(8)?,
        is_sensitive: r.get(9)?,
        created_at: r.get(10)?,
        updated_at: r.get(11)?,
        secret_kind: r.get(12)?,
        has_html: r.get(13)?,
    })
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mem() -> Store {
        Store::open(":memory:").unwrap()
    }

    #[test]
    fn dedup_bumps_instead_of_duplicating() {
        let s = mem();
        let a = ClipItem::from_text("hello").unwrap();
        let r1 = s.insert(&a, None, false, "").unwrap();
        let r2 = s
            .insert(&ClipItem::from_text("hello\r\n").unwrap(), None, false, "")
            .unwrap();
        assert_eq!(r1.id, r2.id, "same content dedups to one row");
        assert_eq!(s.list(100).unwrap().len(), 1);
    }

    #[test]
    fn distinct_items_persist_and_favorite_floats() {
        let s = mem();
        s.insert(&ClipItem::from_text("one").unwrap(), None, false, "")
            .unwrap();
        let two = s
            .insert(&ClipItem::from_text("two").unwrap(), None, false, "")
            .unwrap();
        s.toggle_favorite(&two.id).unwrap();
        let list = s.list(100).unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].id, two.id, "favorite floats to top");
        assert!(list[0].is_favorite);
    }

    #[test]
    fn pinned_floats_above_favorite() {
        let s = mem();
        s.insert(&ClipItem::from_text("plain").unwrap(), None, false, "")
            .unwrap();
        let fav = s
            .insert(&ClipItem::from_text("fav").unwrap(), None, false, "")
            .unwrap();
        let pin = s
            .insert(&ClipItem::from_text("pin").unwrap(), None, false, "")
            .unwrap();
        s.toggle_favorite(&fav.id).unwrap();
        assert!(s.toggle_pin(&pin.id).unwrap());
        let list = s.list(100).unwrap();
        assert_eq!(list[0].id, pin.id, "pinned floats above favorite");
        assert!(list[0].is_pinned);
        assert_eq!(list[1].id, fav.id, "favorite second");
        // Unpin returns to recency order (favorite floats back to top).
        assert!(!s.toggle_pin(&pin.id).unwrap());
        assert_eq!(s.list(100).unwrap()[0].id, fav.id);
    }

    #[test]
    fn rich_text_stores_html_sidecar() {
        let s = mem();
        let item = ClipItem::from_rich("<b>hi</b>".into(), "hi").unwrap();
        let r = s.insert(&item, None, false, "").unwrap();
        assert!(r.has_html, "rich item flagged has_html");
        assert_eq!(r.kind, "text", "kind still derived from plain text");
        assert_eq!(s.html(&r.id).unwrap().as_deref(), Some("<b>hi</b>"));
        assert_eq!(s.plain_text(&r.id).unwrap().as_deref(), Some("hi"));
        // A plain-text item carries no html.
        let t = s
            .insert(&ClipItem::from_text("plain").unwrap(), None, false, "")
            .unwrap();
        assert!(!t.has_html);
        assert!(s.html(&t.id).unwrap().is_none());
    }

    #[test]
    fn files_store_and_paste_roundtrip() {
        let s = mem();
        let item =
            ClipItem::from_files(vec!["C:\\a\\x.txt".into(), "C:\\b\\y.png".into()]).unwrap();
        let r = s.insert(&item, None, false, "").unwrap();
        assert_eq!(r.kind, "files");
        assert!(r.preview_text.contains("x.txt"), "preview shows basenames");
        let files = s.files(&r.id).unwrap().unwrap();
        assert_eq!(files, vec!["C:\\a\\x.txt".to_string(), "C:\\b\\y.png".into()]);
        // Full paths are searchable via FTS.
        assert_eq!(s.search("y.png", 100).unwrap().len(), 1);
        // A non-file item yields None from files().
        let t = s
            .insert(&ClipItem::from_text("plain").unwrap(), None, false, "")
            .unwrap();
        assert!(s.files(&t.id).unwrap().is_none());
    }

    #[test]
    fn sensitive_flag_persists() {
        let s = mem();
        s.insert(&ClipItem::from_text("secret").unwrap(), None, true, "key")
            .unwrap();
        assert!(s.list(100).unwrap()[0].is_sensitive);
    }

    #[test]
    fn delete_hides_from_list() {
        let s = mem();
        let r = s
            .insert(&ClipItem::from_text("x").unwrap(), None, false, "")
            .unwrap();
        s.delete(&r.id).unwrap();
        assert!(s.list(100).unwrap().is_empty());
    }

    #[test]
    fn search_matches_prefix_and_hides_deleted() {
        let s = mem();
        s.insert(&ClipItem::from_text("hello world").unwrap(), None, false, "")
            .unwrap();
        let gone = s
            .insert(&ClipItem::from_text("goodbye planet").unwrap(), None, false, "")
            .unwrap();
        // Prefix match: "wor" finds "world".
        let hits = s.search("wor", 100).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].preview_text, "hello world");
        // Soft-deleted rows are filtered even though still in the FTS index.
        s.delete(&gone.id).unwrap();
        assert!(s.search("goodbye", 100).unwrap().is_empty());
        // Blank / punctuation-only query falls back to the full list.
        assert_eq!(s.search("   ", 100).unwrap().len(), 1);
    }

    #[test]
    fn scope_filters_before_the_row_limit() {
        let s = mem();
        let image = s
            .insert(&ClipItem::from_png(vec![1, 2, 3], 12, 8), None, false, "")
            .unwrap();
        let key = s
            .insert(&ClipItem::from_text("alpha note").unwrap(), None, true, "key")
            .unwrap();
        let newer = s
            .insert(&ClipItem::from_text("alpha newer").unwrap(), None, false, "")
            .unwrap();
        // Same-millisecond inserts tie on updated_at. Pin the order so the
        // unfiltered page is the newest text, not whichever row SQLite returns.
        {
            let conn = s.conn.lock().unwrap();
            for (id, at) in [(&image.id, 1_000_i64), (&key.id, 2_000), (&newer.id, 3_000)] {
                conn.execute(
                    "UPDATE clipboard_items SET created_at = ?1, updated_at = ?1 WHERE id = ?2",
                    params![at, id],
                )
                .unwrap();
            }
        }

        assert_eq!(s.list(1).unwrap()[0].preview_text, "alpha newer");

        let images = s
            .search_scoped("", 1, &HistoryScope::from_filter("image"))
            .unwrap();
        assert_eq!(images.len(), 1);
        assert_eq!(images[0].kind, "image");

        let keys = s
            .search_scoped("alpha", 1, &HistoryScope::from_filter("key"))
            .unwrap();
        assert_eq!(keys.len(), 1);
        assert_eq!(keys[0].secret_kind, "key");

        assert!(s.toggle_favorite(&key.id).unwrap());
        let favs = s
            .search_scoped("", 10, &HistoryScope::from_filter("favorite"))
            .unwrap();
        assert_eq!(favs.len(), 1);
        assert_eq!(favs[0].id, key.id);

        assert!(s
            .search_scoped("alpha", 10, &HistoryScope::from_filter("image"))
            .unwrap()
            .is_empty());
    }

    #[test]
    fn prune_caps_count_but_keeps_favorites() {
        let s = mem();
        for i in 0..5 {
            let rec = s
                .insert(&ClipItem::from_text(&format!("n{i}")).unwrap(), None, false, "")
                .unwrap();
            // Same-millisecond inserts tie on updated_at; pin the order so the
            // oldest row is unambiguously n0.
            let conn = s.conn.lock().unwrap();
            conn.execute(
                "UPDATE clipboard_items SET created_at = ?1, updated_at = ?1 WHERE id = ?2",
                params![1_000 + i, rec.id],
            )
            .unwrap();
        }
        let oldest = s
            .list(100)
            .unwrap()
            .into_iter()
            .find(|r| r.preview_text == "n0")
            .unwrap();
        s.toggle_favorite(&oldest.id).unwrap();

        // Keep newest 2 non-favorites; the favorite is exempt → 3 rows remain.
        let removed = s.prune(Some(2), None).unwrap();
        assert_eq!(removed, 2);
        let left = s.list(100).unwrap();
        assert_eq!(left.len(), 3);
        assert!(left.iter().any(|r| r.preview_text == "n0")); // favorite kept
        assert!(left.iter().any(|r| r.preview_text == "n4")); // newest kept
    }

    #[test]
    fn prune_keeps_pinned_snippets() {
        let s = mem();
        for i in 0..4 {
            let rec = s
                .insert(&ClipItem::from_text(&format!("n{i}")).unwrap(), None, false, "")
                .unwrap();
            let conn = s.conn.lock().unwrap();
            conn.execute(
                "UPDATE clipboard_items SET created_at = ?1, updated_at = ?1 WHERE id = ?2",
                params![1_000 + i, rec.id],
            )
            .unwrap();
        }
        // Pin the oldest; it must survive the count cap like a favorite does.
        let oldest = s
            .list(100)
            .unwrap()
            .into_iter()
            .find(|r| r.preview_text == "n0")
            .unwrap();
        s.toggle_pin(&oldest.id).unwrap();
        s.prune(Some(1), None).unwrap();
        let left = s.list(100).unwrap();
        assert!(left.iter().any(|r| r.preview_text == "n0"), "pinned kept");
    }

    #[test]
    fn prune_keeps_fresh_tombstones_reclaims_aged() {
        let s = mem();
        let r = s
            .insert(&ClipItem::from_text("gone").unwrap(), None, false, "")
            .unwrap();
        s.delete(&r.id).unwrap();
        // Fresh tombstone survives prune (peers may not have synced the delete).
        assert_eq!(s.prune(None, None).unwrap(), 0);
        assert_eq!(s.changes_since(None).unwrap().len(), 1, "tombstone retained");

        // Age it past the grace window → now reclaimable.
        {
            let conn = s.conn.lock().unwrap();
            let old = now_ms() - TOMBSTONE_GRACE_MS - 1;
            conn.execute(
                "UPDATE clipboard_items SET updated_at = ?1 WHERE id = ?2",
                params![old, r.id],
            )
            .unwrap();
        }
        assert_eq!(s.prune(None, None).unwrap(), 1);
        let again = s
            .insert(&ClipItem::from_text("gone").unwrap(), None, false, "")
            .unwrap();
        assert_ne!(again.id, r.id);
    }

    #[test]
    fn clear_before_removes_old_keeps_recent_and_exempt() {
        let s = mem();
        let old = s.insert(&ClipItem::from_text("old").unwrap(), None, false, "").unwrap();
        let fav = s.insert(&ClipItem::from_text("fav").unwrap(), None, false, "").unwrap();
        let pin = s.insert(&ClipItem::from_text("pin").unwrap(), None, false, "").unwrap();
        s.insert(&ClipItem::from_text("recent").unwrap(), None, false, "").unwrap();
        s.toggle_favorite(&fav.id).unwrap();
        s.toggle_pin(&pin.id).unwrap();
        // Backdate old/fav/pin before the cutoff; recent keeps its ~now stamp.
        {
            let conn = s.conn.lock().unwrap();
            for id in [&old.id, &fav.id, &pin.id] {
                conn.execute(
                    "UPDATE clipboard_items SET created_at = 1000 WHERE id = ?1",
                    params![id],
                )
                .unwrap();
            }
        }
        // Clear everything older than cutoff 2000, keeping favorites.
        let removed = s.clear_before(2000, true).unwrap();
        assert_eq!(removed, 1, "only the plain old item goes");
        let left: Vec<String> = s.list(100).unwrap().into_iter().map(|r| r.preview_text).collect();
        assert!(!left.contains(&"old".to_string()));
        assert!(left.contains(&"fav".to_string()), "favorite exempt");
        assert!(left.contains(&"pin".to_string()), "pinned exempt");
        assert!(left.contains(&"recent".to_string()), "recent kept");
    }

    #[test]
    fn clear_can_keep_favorites() {
        let s = mem();
        s.insert(&ClipItem::from_text("plain").unwrap(), None, false, "")
            .unwrap();
        let fav = s
            .insert(&ClipItem::from_text("keep").unwrap(), None, false, "")
            .unwrap();
        let pin = s
            .insert(&ClipItem::from_text("snippet").unwrap(), None, false, "")
            .unwrap();
        s.toggle_favorite(&fav.id).unwrap();
        s.set_pinned(&pin.id, true).unwrap();
        // Repeating the pin must not unpin (snippet save is not a toggle).
        s.set_pinned(&pin.id, true).unwrap();
        assert!(s.list(100).unwrap().iter().any(|r| r.id == pin.id && r.is_pinned));
        assert_eq!(s.clear(true).unwrap(), 1, "plain history goes");
        let left: Vec<_> = s.list(100).unwrap().into_iter().map(|r| r.preview_text).collect();
        assert!(left.contains(&"keep".to_string()), "favorite kept");
        assert!(left.contains(&"snippet".to_string()), "pinned snippet kept");
        assert!(!left.contains(&"plain".to_string()));
        assert_eq!(s.clear(false).unwrap(), 2);
        assert!(s.list(100).unwrap().is_empty());
    }

    #[test]
    fn restore_undoes_soft_delete_and_is_searchable() {
        let s = mem();
        let r = s
            .insert(&ClipItem::from_text("bring me back").unwrap(), None, false, "")
            .unwrap();
        s.delete(&r.id).unwrap();
        assert!(s.list(10).unwrap().is_empty());
        assert!(s.search("back", 10).unwrap().is_empty());
        assert!(s.restore(&r.id).unwrap());
        assert_eq!(s.list(10).unwrap().len(), 1);
        assert_eq!(s.search("back", 10).unwrap().len(), 1);
        assert!(!s.restore(&r.id).unwrap(), "already live");
    }

    #[test]
    fn search_finds_cjk_substring_not_only_prefix() {
        let s = mem();
        s.insert(
            &ClipItem::from_text("明天开会讨论预算").unwrap(),
            None,
            false,
            "",
        )
        .unwrap();
        s.insert(&ClipItem::from_text("hello world").unwrap(), None, false, "")
            .unwrap();
        let hits = s.search("预算", 20).unwrap();
        assert_eq!(hits.len(), 1, "mid-sentence CJK substring must match");
        assert!(hits[0].preview_text.contains("预算"));
        // Not a bag-of-characters match: 会 and 预 are not adjacent.
        assert!(
            s.search("会预", 20).unwrap().is_empty(),
            "scattered CJK characters must not match"
        );
        assert_eq!(s.search("wor", 20).unwrap().len(), 1, "latin prefix still works");
        // Punctuation inside the query must not error or drop the CJK phrase.
        assert_eq!(s.search("预算，", 20).unwrap().len(), 1);
    }

    #[test]
    fn search_rebuilds_unsegmented_fts_index() {
        let path = std::env::temp_dir().join(format!("movo-fts-{}.db", std::process::id()));
        let _ = std::fs::remove_file(&path);
        let id = {
            let s = Store::open(&path).unwrap();
            let rec = s
                .insert(
                    &ClipItem::from_text("明天开会讨论预算").unwrap(),
                    None,
                    false,
                    "",
                )
                .unwrap();
            // Simulate an index built before CJK segmentation, and drop the
            // version marker so the next open rebuilds it.
            {
                let conn = s.conn.lock().unwrap();
                conn.execute("DELETE FROM clipboard_fts", []).unwrap();
                conn.execute(
                    "INSERT INTO clipboard_fts (item_id, body) \
                     SELECT id, preview_text FROM clipboard_items",
                    [],
                )
                .unwrap();
                conn.execute("DELETE FROM sync_meta WHERE key = 'fts_index'", [])
                    .unwrap();
            }
            rec.id
        };
        let s = Store::open(&path).unwrap();
        assert_eq!(s.search("预算", 10).unwrap().len(), 1, "rebuilt index matches");
        assert_eq!(s.list(10).unwrap()[0].id, id);
        drop(s);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn merge_does_not_accept_sensitive_payloads() {
        let s = mem();
        let local = s
            .insert(&ClipItem::from_text("local secret").unwrap(), None, true, "key")
            .unwrap();
        let base = s.changes_since(None).unwrap().pop().unwrap();
        let remote = SyncRow {
            id: "peer-secret".into(),
            preview_text: "sk-from-peer".into(),
            plain_text: Some("sk-from-peer".into()),
            is_sensitive: true,
            secret_kind: "key".into(),
            hlc: tok(u64::MAX / 2),
            ..base.clone()
        };
        assert!(!s.merge(&remote).unwrap(), "peer secret is not stored");
        assert!(s.search("sk-from-peer", 10).unwrap().is_empty());
        assert_eq!(s.list(10).unwrap().len(), 1);

        // An echoed sensitive tombstone must not delete the local copy.
        let echo = SyncRow {
            is_deleted: true,
            hlc: tok(u64::MAX),
            ..base
        };
        assert!(!s.merge(&echo).unwrap());
        assert_eq!(s.list(10).unwrap()[0].id, local.id);
    }

    #[test]
    fn search_tolerates_fts_operator_chars() {
        let s = mem();
        s.insert(&ClipItem::from_text("a AND b OR c").unwrap(), None, false, "")
            .unwrap();
        // Raw FTS operators / quotes must not error out the query.
        assert!(s.search("AND", 100).is_ok());
        assert!(s.search("\"(NEAR", 100).is_ok());
    }

    /// A token that sorts above (or below) anything a live clock emits, for
    /// deterministic LWW tests.
    fn tok(wall: u64) -> String {
        format!("{:016x}{:04x}{:08x}", wall, 0u16, 0u32)
    }

    #[test]
    fn hlc_stamps_are_strictly_increasing() {
        let s = mem();
        let a = s
            .insert(&ClipItem::from_text("1").unwrap(), None, false, "")
            .unwrap();
        let b = s
            .insert(&ClipItem::from_text("2").unwrap(), None, false, "")
            .unwrap();
        s.toggle_favorite(&a.id).unwrap(); // a third stamp on an existing row
        let mut hlcs: Vec<String> = s
            .changes_since(None)
            .unwrap()
            .into_iter()
            .map(|r| r.hlc)
            .collect();
        let sorted = {
            let mut v = hlcs.clone();
            v.sort();
            v
        };
        // changes_since already sorts ascending; all stamps must be distinct.
        assert_eq!(hlcs, sorted);
        hlcs.dedup();
        assert_eq!(hlcs.len(), 2, "one stamp per row, all unique");
        assert_ne!(a.id, b.id);
    }

    #[test]
    fn changes_since_respects_cursor() {
        let s = mem();
        s.insert(&ClipItem::from_text("old").unwrap(), None, false, "")
            .unwrap();
        let cursor = s.changes_since(None).unwrap()[0].hlc.clone();
        s.insert(&ClipItem::from_text("new").unwrap(), None, false, "")
            .unwrap();
        let after = s.changes_since(Some(&cursor)).unwrap();
        assert_eq!(after.len(), 1);
        assert_eq!(after[0].preview_text, "new");
    }

    #[test]
    fn merge_lww_newer_remote_wins_older_ignored() {
        let s = mem();
        let r = s
            .insert(&ClipItem::from_text("hi").unwrap(), None, false, "")
            .unwrap();
        let mut row = s.changes_since(None).unwrap().pop().unwrap();

        // Remote favorite with a clearly-newer HLC → applied.
        row.is_favorite = true;
        row.hlc = tok(u64::MAX);
        assert!(s.merge(&row).unwrap());
        assert!(s.list(100).unwrap()[0].is_favorite);

        // Same remote re-sent (equal HLC) → no-op.
        assert!(!s.merge(&row).unwrap());

        // Older remote trying to un-favorite → ignored.
        row.is_favorite = false;
        row.hlc = tok(0);
        assert!(!s.merge(&row).unwrap());
        assert!(s.list(100).unwrap()[0].is_favorite, "stale write lost");
        assert_eq!(r.id, s.list(100).unwrap()[0].id);
    }

    #[test]
    fn merge_inserts_unseen_remote_row() {
        let s = mem();
        let base = {
            s.insert(&ClipItem::from_text("local").unwrap(), None, false, "")
                .unwrap();
            s.changes_since(None).unwrap().pop().unwrap()
        };
        let remote = SyncRow {
            id: "remote-device-row".into(),
            preview_text: "from peer".into(),
            plain_text: Some("from peer".into()),
            hlc: tok(u64::MAX),
            ..base
        };
        assert!(s.merge(&remote).unwrap());
        let list = s.list(100).unwrap();
        assert_eq!(list.len(), 2);
        assert!(list.iter().any(|r| r.id == "remote-device-row"));
        // Content + FTS came across too.
        assert_eq!(s.search("peer", 100).unwrap().len(), 1);
    }

    #[test]
    fn migrate_upgrades_pre_sync_db() {
        // A db shaped like phases 1-4 (no hlc / is_sensitive columns, no sync
        // tables). Reopening through the real migrate must not fail on the
        // missing `hlc` column when building its index.
        let path = std::env::temp_dir().join(format!("movo-migtest-{}.db", std::process::id()));
        let _ = std::fs::remove_file(&path);
        {
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch(
                "CREATE TABLE clipboard_items (
                    id TEXT PRIMARY KEY, content_hash TEXT NOT NULL, kind TEXT NOT NULL,
                    preview_text TEXT NOT NULL, source_app TEXT,
                    is_favorite INTEGER NOT NULL DEFAULT 0,
                    is_deleted INTEGER NOT NULL DEFAULT 0,
                    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_used_at INTEGER);
                 CREATE TABLE clipboard_content (item_id TEXT PRIMARY KEY, plain_text TEXT, image_png BLOB);",
            )
            .unwrap();
            conn.execute(
                "INSERT INTO clipboard_items (id, content_hash, kind, preview_text, created_at, updated_at) \
                 VALUES ('x', 'h', 'text', 'hi', 1, 1)",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO clipboard_content (item_id, plain_text) VALUES ('x', 'hi')",
                [],
            )
            .unwrap();
        }
        let s = Store::open(&path).unwrap();
        assert_eq!(s.list(100).unwrap().len(), 1, "old row survives the upgrade");
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn device_allowlist_add_remove_and_meta() {
        let s = mem();
        assert!(s.list_devices().unwrap().is_empty());

        s.add_device("age1aaa", "laptop", "node-a").unwrap();
        s.add_device("age1bbb", "phone", "node-b").unwrap();
        assert_eq!(s.list_devices().unwrap().len(), 2);

        // Re-pairing refreshes name + node id in place, no duplicate.
        s.add_device("age1aaa", "work-laptop", "node-a2").unwrap();
        let devs = s.list_devices().unwrap();
        assert_eq!(devs.len(), 2);
        assert_eq!(devs[0].name, "work-laptop");
        assert_eq!(devs[0].endpoint_id, "node-a2");

        // Revoke drops exactly one; removing again is a no-op.
        assert!(s.remove_device("age1aaa").unwrap());
        assert!(!s.remove_device("age1aaa").unwrap());
        assert_eq!(s.list_devices().unwrap().len(), 1);
        assert_eq!(s.list_devices().unwrap()[0].recipient, "age1bbb");

        // Generic meta round-trips + upserts.
        assert_eq!(s.meta_get("epoch").unwrap(), None);
        s.meta_set("epoch", "1").unwrap();
        s.meta_set("epoch", "2").unwrap();
        assert_eq!(s.meta_get("epoch").unwrap().as_deref(), Some("2"));
    }

    #[test]
    fn recognized_image_text_is_searchable_and_plain_paste_only() {
        let s = mem();
        let img = s
            .insert(&ClipItem::from_png(vec![9, 8, 7], 12, 8), None, false, "")
            .unwrap();
        let updated_at = img.updated_at;
        let rec = s
            .attach_recognized_text(&img.id, "  发票号码  ")
            .unwrap()
            .unwrap();
        assert_eq!(rec.plain_text.as_deref(), Some("发票号码"));
        assert_eq!(rec.updated_at, updated_at);
        assert!(!rec.is_sensitive);
        let hits = s.search("发票", 10).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, img.id);
        assert!(matches!(
            s.paste_plan(&img.id, false).unwrap(),
            PastePlan::Image(png) if png == vec![9, 8, 7]
        ));
        assert!(matches!(
            s.paste_plan(&img.id, true).unwrap(),
            PastePlan::Text(text) if text == "发票号码"
        ));
        // No words yet: plain paste has nothing to write, the picture stays.
        let bare = s
            .insert(&ClipItem::from_png(vec![1], 4, 4), None, false, "")
            .unwrap();
        assert!(s.paste_plan(&bare.id, true).is_err());
        assert!(matches!(
            s.paste_plan(&bare.id, false).unwrap(),
            PastePlan::Image(_)
        ));
    }

    #[test]
    fn recognized_private_key_is_not_indexed() {
        let s = mem();
        let img = s
            .insert(&ClipItem::from_png(vec![1, 2, 3], 2, 2), None, false, "")
            .unwrap();
        let key = "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----";
        assert!(s.attach_recognized_text(&img.id, key).unwrap().is_none());
        assert!(s.search("PRIVATE", 10).unwrap().is_empty());
        assert!(s.plain_text(&img.id).unwrap().is_none());
    }

    #[test]
    fn plain_paste_strips_html_and_file_lists() {
        let s = mem();
        let rich = ClipItem::from_rich("<b>预算</b>".into(), "预算").unwrap();
        let rec = s.insert(&rich, None, false, "").unwrap();
        match s.paste_plan(&rec.id, false).unwrap() {
            PastePlan::Html { html, plain } => {
                assert!(html.contains("预算"));
                assert_eq!(plain, "预算");
            }
            other => panic!("expected html, got {other:?}"),
        }
        assert!(matches!(
            s.paste_plan(&rec.id, true).unwrap(),
            PastePlan::Text(text) if text == "预算"
        ));
        let files = ClipItem::from_files(vec!["/tmp/a.txt".into(), "/tmp/b.txt".into()]).unwrap();
        let rec = s.insert(&files, None, false, "").unwrap();
        assert!(matches!(
            s.paste_plan(&rec.id, false).unwrap(),
            PastePlan::Files(paths) if paths == vec!["/tmp/a.txt".to_string(), "/tmp/b.txt".to_string()]
        ));
        assert!(matches!(
            s.paste_plan(&rec.id, true).unwrap(),
            PastePlan::Text(text) if text == "/tmp/a.txt\n/tmp/b.txt"
        ));
    }

    #[test]
    fn recognized_token_is_flagged_sensitive() {
        let s = mem();
        let img = s
            .insert(&ClipItem::from_png(vec![4, 5], 2, 2), None, false, "")
            .unwrap();
        let rec = s
            .attach_recognized_text(&img.id, "sk-abcdefghijklmnopqrstuvwxyz012345")
            .unwrap()
            .unwrap();
        assert!(rec.is_sensitive);
        assert_eq!(rec.secret_kind, "key");
        assert_eq!(s.search("abcdefghijklmnopqrstuvwxyz", 10).unwrap().len(), 1);
    }

    #[test]
    fn search_page_reports_a_row_past_the_limit() {
        let s = mem();
        for (i, text) in ["oldest", "middle", "newest"].iter().enumerate() {
            let rec = s
                .insert(&ClipItem::from_text(text).unwrap(), None, false, "")
                .unwrap();
            // Stamp distinct times so the limit drops the oldest, not a tie.
            // Drop the guard before the next insert or search, which lock too.
            {
                let conn = s.conn.lock().unwrap();
                conn.execute(
                    "UPDATE clipboard_items SET updated_at = ?1 WHERE id = ?2",
                    params![1000 + i as i64, rec.id],
                )
                .unwrap();
            }
        }
        let (page, truncated) = s.search_page("", 2, &HistoryScope::default()).unwrap();
        assert!(truncated);
        assert_eq!(page.len(), 2);
        assert!(page.iter().all(|r| r.preview_text != "oldest"));
        let (all, truncated) = s.search_page("", 10, &HistoryScope::default()).unwrap();
        assert!(!truncated);
        assert_eq!(all.len(), 3);
    }

    #[test]
    fn merge_fills_image_text_that_arrives_later() {
        let s = mem();
        let img = s
            .insert(&ClipItem::from_png(vec![9, 8, 7], 12, 8), None, false, "")
            .unwrap();
        let early = s.changes_since(None).unwrap().pop().unwrap();
        let peer = mem();
        assert!(peer.merge(&early).unwrap());
        assert!(peer.plain_text(&img.id).unwrap().is_none());

        s.attach_recognized_text(&img.id, "发票号码").unwrap();
        let later = s
            .changes_since(Some(&early.hlc))
            .unwrap()
            .into_iter()
            .find(|r| r.id == img.id)
            .unwrap();
        assert_eq!(later.plain_text.as_deref(), Some("发票号码"));
        assert!(peer.merge(&later).unwrap());
        assert_eq!(peer.plain_text(&img.id).unwrap().as_deref(), Some("发票号码"));
        assert_eq!(peer.search("发票", 10).unwrap().len(), 1);

        // An older envelope must not wipe the words that already landed.
        assert!(!peer.merge(&early).unwrap());
        assert_eq!(peer.plain_text(&img.id).unwrap().as_deref(), Some("发票号码"));
    }

    #[test]
    fn merge_rejects_unknown_envelope_version() {
        let s = mem();
        s.insert(&ClipItem::from_text("x").unwrap(), None, false, "")
            .unwrap();
        let mut row = s.changes_since(None).unwrap().pop().unwrap();
        row.v = 99;
        assert!(s.merge(&row).is_err());
    }
}
