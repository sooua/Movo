//! Local-first history store: SQLite persistence with content-hash dedup.
//!
//! Schema is intentionally minimal for the local MVP (phases 1-2). Sync and
//! encryption columns are added when those phases land, via [`migrate`].

use std::{
    path::Path,
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};

use anyhow::Result;
use movo_clipboard::ClipItem;
use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;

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
    pub source_app: Option<String>,
    pub is_favorite: bool,
    pub is_sensitive: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

pub struct Store {
    conn: Mutex<Connection>,
}

impl Store {
    pub fn open(path: impl AsRef<Path>) -> Result<Self> {
        let conn = Connection::open(path)?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "foreign_keys", "ON")?;
        migrate(&conn)?;
        Ok(Store {
            conn: Mutex::new(conn),
        })
    }

    /// Insert an item, deduping by (content_hash, kind). If it already exists
    /// (and is not deleted), the existing row is bumped to the top instead of
    /// creating a duplicate. Returns the resulting record.
    pub fn insert(
        &self,
        item: &ClipItem,
        source_app: Option<&str>,
        is_sensitive: bool,
    ) -> Result<Record> {
        let hash = item.content_hash();
        let kind = item.kind().as_str();
        let now = now_ms();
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
                "UPDATE clipboard_items SET updated_at = ?1, last_used_at = ?1 WHERE id = ?2",
                params![now, id],
            )?;
            return fetch(&conn, &id);
        }

        let id = uuid::Uuid::new_v4().to_string();
        conn.execute(
            "INSERT INTO clipboard_items \
             (id, content_hash, kind, preview_text, source_app, is_sensitive, created_at, updated_at, last_used_at) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7, ?7)",
            params![id, hash, kind, item.preview(), source_app, is_sensitive, now],
        )?;
        let image = match item {
            ClipItem::Image { png, .. } => Some(png.as_slice()),
            _ => None,
        };
        conn.execute(
            "INSERT INTO clipboard_content (item_id, plain_text, image_png) VALUES (?1, ?2, ?3)",
            params![id, item.plain_text(), image],
        )?;
        conn.execute(
            "INSERT INTO clipboard_fts (item_id, body) VALUES (?1, ?2)",
            params![id, fts_body(item.preview(), item.plain_text())],
        )?;
        fetch(&conn, &id)
    }

    /// Full-text search over preview + text payloads (FTS5). Falls back to
    /// [`list`] when `query` has no searchable tokens. Favorites float, then
    /// most-recent-first — same ordering as [`list`].
    pub fn search(&self, query: &str, limit: u32) -> Result<Vec<Record>> {
        let Some(match_query) = fts_query(query) else {
            return self.list(limit);
        };
        let conn = self.conn.lock().expect("store mutex poisoned");
        let mut stmt = conn.prepare(
            "SELECT i.id, i.content_hash, i.kind, i.preview_text, c.plain_text, \
                    c.image_png IS NOT NULL, i.source_app, i.is_favorite, i.is_sensitive, \
                    i.created_at, i.updated_at \
             FROM clipboard_fts f \
             JOIN clipboard_items i ON i.id = f.item_id \
             JOIN clipboard_content c ON c.item_id = i.id \
             WHERE f.body MATCH ?1 AND i.is_deleted = 0 \
             ORDER BY i.is_favorite DESC, i.updated_at DESC LIMIT ?2",
        )?;
        let rows = stmt
            .query_map(params![match_query, limit], row_to_record)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    /// Most-recent-first history, favorites floated to the top.
    pub fn list(&self, limit: u32) -> Result<Vec<Record>> {
        let conn = self.conn.lock().expect("store mutex poisoned");
        let mut stmt = conn.prepare(
            "SELECT i.id, i.content_hash, i.kind, i.preview_text, c.plain_text, \
                    c.image_png IS NOT NULL, i.source_app, i.is_favorite, i.is_sensitive, \
                    i.created_at, i.updated_at \
             FROM clipboard_items i JOIN clipboard_content c ON c.item_id = i.id \
             WHERE i.is_deleted = 0 \
             ORDER BY i.is_favorite DESC, i.updated_at DESC LIMIT ?1",
        )?;
        let rows = stmt
            .query_map(params![limit], row_to_record)?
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

    /// Soft-delete a single item.
    pub fn delete(&self, id: &str) -> Result<()> {
        let conn = self.conn.lock().expect("store mutex poisoned");
        conn.execute(
            "UPDATE clipboard_items SET is_deleted = 1, updated_at = ?2 WHERE id = ?1",
            params![id, now_ms()],
        )?;
        Ok(())
    }

    /// Toggle favorite flag; returns the new value.
    pub fn toggle_favorite(&self, id: &str) -> Result<bool> {
        let conn = self.conn.lock().expect("store mutex poisoned");
        conn.execute(
            "UPDATE clipboard_items \
             SET is_favorite = 1 - is_favorite, updated_at = ?2 WHERE id = ?1",
            params![id, now_ms()],
        )?;
        let fav: bool = conn.query_row(
            "SELECT is_favorite FROM clipboard_items WHERE id = ?1",
            params![id],
            |r| r.get(0),
        )?;
        Ok(fav)
    }

    /// Enforce the retention policy by hard-deleting rows (freeing disk, unlike
    /// [`delete`]'s soft-delete). Favorites are always kept and never counted
    /// against `max_items`. Returns the number of rows removed. Cheap to call
    /// after every insert: no-ops when nothing exceeds the limits.
    ///
    /// Removed: all soft-deleted tombstones (the local MVP has no sync yet, so
    /// nothing needs them); non-favorite items older than `retention_days`; and
    /// non-favorite items beyond the newest `max_items`.
    pub fn prune(&self, max_items: Option<u32>, retention_days: Option<u32>) -> Result<usize> {
        let conn = self.conn.lock().expect("store mutex poisoned");
        let mut ids = collect_ids(
            &conn,
            "SELECT id FROM clipboard_items WHERE is_deleted = 1",
            params![],
        )?;
        if let Some(days) = retention_days {
            let cutoff = now_ms() - (days as i64) * 86_400_000;
            ids.extend(collect_ids(
                &conn,
                "SELECT id FROM clipboard_items \
                 WHERE is_favorite = 0 AND is_deleted = 0 AND created_at < ?1",
                params![cutoff],
            )?);
        }
        if let Some(max) = max_items {
            // LIMIT -1 = unbounded; OFFSET skips the newest `max` kept rows.
            ids.extend(collect_ids(
                &conn,
                "SELECT id FROM clipboard_items \
                 WHERE is_favorite = 0 AND is_deleted = 0 \
                 ORDER BY updated_at DESC LIMIT -1 OFFSET ?1",
                params![max],
            )?);
        }
        hard_delete(&conn, &ids)
    }

    /// Wipe history. With `keep_favorites`, favorited rows survive; otherwise
    /// everything goes. Returns the number of rows removed.
    pub fn clear(&self, keep_favorites: bool) -> Result<usize> {
        let conn = self.conn.lock().expect("store mutex poisoned");
        let sql = if keep_favorites {
            "SELECT id FROM clipboard_items WHERE is_favorite = 0"
        } else {
            "SELECT id FROM clipboard_items"
        };
        let ids = collect_ids(&conn, sql, params![])?;
        hard_delete(&conn, &ids)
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

fn migrate(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS clipboard_items (
            id            TEXT PRIMARY KEY,
            content_hash  TEXT NOT NULL,
            kind          TEXT NOT NULL,
            preview_text  TEXT NOT NULL,
            source_app    TEXT,
            is_favorite   INTEGER NOT NULL DEFAULT 0,
            is_sensitive  INTEGER NOT NULL DEFAULT 0,
            is_deleted    INTEGER NOT NULL DEFAULT 0,
            created_at    INTEGER NOT NULL,
            updated_at    INTEGER NOT NULL,
            last_used_at  INTEGER
        );
        CREATE TABLE IF NOT EXISTS clipboard_content (
            item_id    TEXT PRIMARY KEY,
            plain_text TEXT,
            image_png  BLOB,
            FOREIGN KEY(item_id) REFERENCES clipboard_items(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_items_active
            ON clipboard_items(is_deleted, is_favorite, updated_at);
        CREATE INDEX IF NOT EXISTS idx_items_hash
            ON clipboard_items(content_hash, kind);",
    )?;
    // Pre-existing dbs (created before is_sensitive existed) get the column
    // added; duplicate-column error on fresh dbs is expected and ignored.
    let _ = conn.execute(
        "ALTER TABLE clipboard_items ADD COLUMN is_sensitive INTEGER NOT NULL DEFAULT 0",
        [],
    );
    // Full-text index (FTS5, bundled with rusqlite). Standalone table keyed by
    // item_id; soft-deletes are filtered at query time via a JOIN, so rows are
    // never removed here. Backfill runs once when the index is empty (covers
    // dbs created before FTS5 existed).
    conn.execute_batch(
        "CREATE VIRTUAL TABLE IF NOT EXISTS clipboard_fts
            USING fts5(item_id UNINDEXED, body, tokenize = 'unicode61');",
    )?;
    let fts_count: i64 = conn.query_row("SELECT count(*) FROM clipboard_fts", [], |r| r.get(0))?;
    if fts_count == 0 {
        conn.execute(
            "INSERT INTO clipboard_fts (item_id, body)
             SELECT i.id, i.preview_text || ' ' || COALESCE(c.plain_text, '')
             FROM clipboard_items i JOIN clipboard_content c ON c.item_id = i.id",
            [],
        )?;
    }
    Ok(())
}

/// Text indexed for one item: preview plus its text payload (if any).
fn fts_body(preview: String, plain_text: Option<&str>) -> String {
    match plain_text {
        Some(t) => format!("{preview} {t}"),
        None => preview,
    }
}

/// Turn raw user input into a safe FTS5 MATCH expression: each token becomes a
/// quoted prefix term (implicit AND). Returns `None` when nothing searchable
/// remains, so callers fall back to a plain list. Quoting neutralises FTS5
/// operator syntax so arbitrary input can't produce a query error.
fn fts_query(input: &str) -> Option<String> {
    let terms: Vec<String> = input
        .split_whitespace()
        .map(|tok| tok.replace('"', ""))
        .filter(|tok| !tok.is_empty())
        .map(|tok| format!("\"{tok}\"*"))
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
                c.image_png IS NOT NULL, i.source_app, i.is_favorite, i.is_sensitive, \
                i.created_at, i.updated_at \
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
        is_sensitive: r.get(8)?,
        created_at: r.get(9)?,
        updated_at: r.get(10)?,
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
        let r1 = s.insert(&a, None, false).unwrap();
        let r2 = s
            .insert(&ClipItem::from_text("hello\r\n").unwrap(), None, false)
            .unwrap();
        assert_eq!(r1.id, r2.id, "same content dedups to one row");
        assert_eq!(s.list(100).unwrap().len(), 1);
    }

    #[test]
    fn distinct_items_persist_and_favorite_floats() {
        let s = mem();
        s.insert(&ClipItem::from_text("one").unwrap(), None, false)
            .unwrap();
        let two = s
            .insert(&ClipItem::from_text("two").unwrap(), None, false)
            .unwrap();
        s.toggle_favorite(&two.id).unwrap();
        let list = s.list(100).unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].id, two.id, "favorite floats to top");
        assert!(list[0].is_favorite);
    }

    #[test]
    fn sensitive_flag_persists() {
        let s = mem();
        s.insert(&ClipItem::from_text("secret").unwrap(), None, true)
            .unwrap();
        assert!(s.list(100).unwrap()[0].is_sensitive);
    }

    #[test]
    fn delete_hides_from_list() {
        let s = mem();
        let r = s
            .insert(&ClipItem::from_text("x").unwrap(), None, false)
            .unwrap();
        s.delete(&r.id).unwrap();
        assert!(s.list(100).unwrap().is_empty());
    }

    #[test]
    fn search_matches_prefix_and_hides_deleted() {
        let s = mem();
        s.insert(&ClipItem::from_text("hello world").unwrap(), None, false)
            .unwrap();
        let gone = s
            .insert(&ClipItem::from_text("goodbye planet").unwrap(), None, false)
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
    fn prune_caps_count_but_keeps_favorites() {
        let s = mem();
        for i in 0..5 {
            s.insert(&ClipItem::from_text(&format!("n{i}")).unwrap(), None, false)
                .unwrap();
        }
        // Favorite the oldest so we can prove it survives the count cap.
        let oldest = &s.list(100).unwrap()[4];
        assert_eq!(oldest.preview_text, "n0");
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
    fn prune_reclaims_soft_deleted() {
        let s = mem();
        let r = s
            .insert(&ClipItem::from_text("gone").unwrap(), None, false)
            .unwrap();
        s.delete(&r.id).unwrap();
        assert_eq!(s.prune(None, None).unwrap(), 1);
        // Row is truly gone: FTS no longer resurrects it on re-insert dedup.
        let again = s
            .insert(&ClipItem::from_text("gone").unwrap(), None, false)
            .unwrap();
        assert_ne!(again.id, r.id);
    }

    #[test]
    fn clear_can_keep_favorites() {
        let s = mem();
        s.insert(&ClipItem::from_text("plain").unwrap(), None, false)
            .unwrap();
        let fav = s
            .insert(&ClipItem::from_text("keep").unwrap(), None, false)
            .unwrap();
        s.toggle_favorite(&fav.id).unwrap();
        assert_eq!(s.clear(true).unwrap(), 1);
        assert_eq!(s.list(100).unwrap().len(), 1);
        assert_eq!(s.clear(false).unwrap(), 1);
        assert!(s.list(100).unwrap().is_empty());
    }

    #[test]
    fn search_tolerates_fts_operator_chars() {
        let s = mem();
        s.insert(&ClipItem::from_text("a AND b OR c").unwrap(), None, false)
            .unwrap();
        // Raw FTS operators / quotes must not error out the query.
        assert!(s.search("AND", 100).is_ok());
        assert!(s.search("\"(NEAR", 100).is_ok());
    }
}
