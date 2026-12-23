//! Local-first history store: SQLite persistence with content-hash dedup.
//!
//! Schema is intentionally minimal for the local MVP (phases 1-2). Sync and
//! encryption columns are added when those phases land, via [`migrate`].

use std::{
    path::Path,
    sync::Mutex,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use anyhow::{bail, Result};
use movo_clipboard::ClipItem;
use rusqlite::{functions::FunctionFlags, params, Connection, OptionalExtension};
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
    /// Text recognised in an image item (OCR), filled in after capture.
    pub ocr_text: Option<String>,
    /// User label / group (snippet groups); "" when unset.
    pub label: String,
    /// Text-expander abbreviation (e.g. ";addr"); "" when unset.
    pub abbrev: String,
}

/// What a history query is narrowed to; the default matches everything.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct ItemFilter {
    pub kind: Option<String>,
    pub sensitive: bool,
    pub favorite: bool,
    pub source_app: Option<String>,
    pub label: Option<String>,
    /// Only items last used at or after this time (epoch ms).
    pub since: Option<i64>,
}

/// The distinct source apps and labels of live items, sorted.
#[derive(Debug, Clone, Serialize)]
pub struct Sources {
    pub apps: Vec<String>,
    pub labels: Vec<String>,
}

/// SQL for an [`ItemFilter`], bound as ?1..?6 by both history queries.
const FILTER_SQL: &str = "(?1 IS NULL OR i.kind = ?1) AND (?2 = 0 OR i.is_sensitive = 1) \
     AND (?3 = 0 OR i.is_favorite = 1) AND (?4 IS NULL OR i.source_app = ?4) \
     AND (?5 IS NULL OR i.label = ?5) AND (?6 IS NULL OR i.updated_at >= ?6)";

/// Words of one search that are looked up; a longer query (a pasted paragraph)
/// is matched on its first ones.
const MAX_TERMS: usize = 32;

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
    #[serde(default)]
    pub ocr_text: Option<String>,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub abbrev: String,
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
        add_has_text(&conn)?;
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

        // One transaction, so an item is never stored without its search entry.
        let tx = conn.unchecked_transaction()?;
        let id = uuid::Uuid::new_v4().to_string();
        tx.execute(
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
        tx.execute(
            "INSERT INTO clipboard_content (item_id, plain_text, image_png, html) \
             VALUES (?1, ?2, ?3, ?4)",
            params![id, plain, image, item.html()],
        )?;
        index_item(&tx, &id, &index_text(kind, &item.preview(), plain, None))?;
        tx.commit()?;
        fetch(&conn, &id)
    }

    /// Search text payloads, OCR text, groups, abbreviations and source app
    /// names. A blank `query` is [`list`].
    /// Items matched only by the app they came from go last; otherwise the
    /// order is the same as [`list`].
    pub fn search(&self, query: &str, limit: u32) -> Result<Vec<Record>> {
        self.search_filtered(query, &ItemFilter::default(), limit)
    }

    /// [`search`](Self::search) within the items a filter lets through, so
    /// `limit` counts matching rows. Every word has to match, each one anywhere.
    pub fn search_filtered(&self, query: &str, filter: &ItemFilter, limit: u32) -> Result<Vec<Record>> {
        let mut terms: Vec<Term> = query.split_whitespace().map(Term::parse).take(MAX_TERMS).collect();
        // The index has no short symbols. Beside other words they are left out,
        // so `a => b` still finds its text; alone they are looked up in previews.
        if terms.iter().any(Term::indexed) {
            terms.retain(Term::indexed);
        }
        if terms.is_empty() {
            return self.list_filtered(filter, limit);
        }
        let conn = self.conn.lock().expect("store mutex poisoned");
        let apps = distinct_apps(&conn)?;

        let mut args: Vec<rusqlite::types::Value> = vec![
            filter.kind.clone().into(),
            filter.sensitive.into(),
            filter.favorite.into(),
            filter.source_app.clone().into(),
            filter.label.clone().into(),
            filter.since.into(),
            limit.into(),
        ];
        let mut bind = |v: String| {
            args.push(v.into());
            format!("?{}", args.len())
        };
        // Per word: the items it is found in, and the condition that also accepts
        // items from an app it names.
        let mut hits = Vec::new();
        let mut own = Vec::new();
        let mut matches = Vec::new();
        for (n, term) in terms.iter().enumerate() {
            let mut lookups = Vec::new();
            if let Some(q) = &term.words {
                lookups.push(format!("SELECT rowid FROM search_words WHERE search_words MATCH {}", bind(q.clone())));
            }
            if let Some(q) = &term.grams {
                lookups.push(format!("SELECT rowid FROM search_grams WHERE search_grams MATCH {}", bind(q.clone())));
            }
            let text = bind(term.text.to_lowercase());
            let found = if lookups.is_empty() {
                format!("SELECT id AS item_id FROM clipboard_items WHERE has_text(preview_text, {text})")
            } else {
                format!("SELECT item_id FROM search_docs WHERE doc IN ({})", lookups.join(" UNION "))
            };
            hits.push(format!(
                "t{n} AS MATERIALIZED ({found} \
                 UNION SELECT id FROM clipboard_items WHERE (label != '' OR abbrev != '') \
                 AND (has_text(label, {text}) OR has_text(abbrev, {text})))"
            ));
            let from: Vec<String> = apps.iter().filter(|a| term.names_app(a)).map(|a| bind(a.clone())).collect();
            let from = from.join(", ");
            // The first word supplies the candidates, the others narrow them.
            if n == 0 {
                let mut candidates = "found AS MATERIALIZED (SELECT item_id FROM t0".to_string();
                if !from.is_empty() {
                    candidates += &format!(
                        " UNION SELECT id FROM clipboard_items WHERE is_deleted = 0 AND source_app IN ({from})"
                    );
                }
                hits.push(candidates + ")");
            } else if from.is_empty() {
                matches.push(format!(" AND i.id IN t{n}"));
            } else {
                matches.push(format!(" AND (i.id IN t{n} OR i.source_app IN ({from}))"));
            }
            own.push(format!("i.id IN t{n}"));
        }
        // Pick the page from the light table first; only its rows load their text.
        let mut stmt = conn.prepare(&format!(
            "WITH {}, page AS MATERIALIZED ( \
                 SELECT i.id, {} AS own FROM found CROSS JOIN clipboard_items i ON i.id = found.item_id \
                 WHERE i.is_deleted = 0 AND {FILTER_SQL}{} \
                 ORDER BY own DESC, i.is_pinned DESC, i.is_favorite DESC, i.updated_at DESC LIMIT ?7) \
             SELECT {RECORD_COLS} FROM page p \
             JOIN clipboard_items i ON i.id = p.id \
             JOIN clipboard_content c ON c.item_id = i.id \
             ORDER BY p.own DESC, i.is_pinned DESC, i.is_favorite DESC, i.updated_at DESC",
            hits.join(", "),
            own.join(" AND "),
            matches.concat(),
        ))?;
        let rows = stmt
            .query_map(rusqlite::params_from_iter(args), row_to_record)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    /// Finish the search index after an upgrade: the middles of words and the
    /// text in images. Newest items first, at most `batch` per call and no longer
    /// than about [`INDEX_SLICE`], so other work gets its turn in between.
    /// Returns whether there may be more; after an error, call it again.
    pub fn index_pending(&self, batch: u32) -> Result<bool> {
        let conn = self.conn.lock().expect("store mutex poisoned");
        let started = Instant::now();
        let tx = conn.unchecked_transaction()?;
        let docs = tx
            .prepare("SELECT doc, item_id FROM search_docs WHERE grams = 0 ORDER BY doc DESC LIMIT ?1")?
            .query_map(params![batch], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<rusqlite::Result<Vec<(i64, String)>>>()?;
        let mut done = 0;
        for (doc, id) in &docs {
            match item_text(&tx, id) {
                Ok(Some((text, has_ocr))) => {
                    if has_ocr {
                        tx.execute("DELETE FROM search_words WHERE rowid = ?1", params![doc])?;
                        add_words(&tx, *doc, &text)?;
                    }
                    index_grams(&tx, *doc, &text)?;
                }
                Ok(None) => {}
                // A damaged item must not keep the older ones from being indexed.
                Err(e) => eprintln!("[movo] search index: skipped an unreadable item: {e}"),
            }
            tx.execute("UPDATE search_docs SET grams = 1 WHERE doc = ?1", params![doc])?;
            done += 1;
            if started.elapsed() > INDEX_SLICE {
                break;
            }
        }
        tx.commit()?;
        Ok(done < docs.len() || docs.len() == batch as usize)
    }

    /// One live item by id.
    pub fn get(&self, id: &str) -> Result<Option<Record>> {
        let conn = self.conn.lock().expect("store mutex poisoned");
        let rec = conn
            .query_row(
                &format!(
                    "SELECT {RECORD_COLS} \
                     FROM clipboard_items i JOIN clipboard_content c ON c.item_id = i.id \
                     WHERE i.id = ?1 AND i.is_deleted = 0"
                ),
                params![id],
                row_to_record,
            )
            .optional()?;
        Ok(rec)
    }

    /// Most-recent-first history, favorites floated to the top.
    pub fn list(&self, limit: u32) -> Result<Vec<Record>> {
        self.list_filtered(&ItemFilter::default(), limit)
    }

    fn list_filtered(&self, filter: &ItemFilter, limit: u32) -> Result<Vec<Record>> {
        let conn = self.conn.lock().expect("store mutex poisoned");
        let mut stmt = conn.prepare(
            &format!(
            "SELECT {RECORD_COLS} \
             FROM clipboard_items i JOIN clipboard_content c ON c.item_id = i.id \
             WHERE i.is_deleted = 0 AND {FILTER_SQL} \
             ORDER BY i.is_pinned DESC, i.is_favorite DESC, i.updated_at DESC LIMIT ?7"
        ))?;
        let rows = stmt
            .query_map(
                params![filter.kind, filter.sensitive, filter.favorite, filter.source_app, filter.label, filter.since, limit],
                row_to_record,
            )?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    /// The source apps (snippets aside) and labels live items carry.
    pub fn sources(&self) -> Result<Sources> {
        let conn = self.conn.lock().expect("store mutex poisoned");
        Ok(Sources {
            apps: distinct_apps(&conn)?,
            labels: distinct_strings(
                &conn,
                "SELECT DISTINCT label FROM clipboard_items \
                 WHERE is_deleted = 0 AND label != '' ORDER BY label",
            )?,
        })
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

    /// Store the text recognised in an image item and index it for search.
    /// Stamps a fresh HLC so the text reaches peers.
    pub fn set_ocr_text(&self, id: &str, text: &str) -> Result<()> {
        let hlc = self.stamp();
        let conn = self.conn.lock().expect("store mutex poisoned");
        let tx = conn.unchecked_transaction()?;
        tx.execute(
            "UPDATE clipboard_content SET ocr_text = ?2 WHERE item_id = ?1",
            params![id, text],
        )?;
        tx.execute(
            "UPDATE clipboard_items SET hlc = ?2 WHERE id = ?1",
            params![id, hlc],
        )?;
        reindex(&tx, id)?;
        tx.commit()?;
        Ok(())
    }

    /// Set an item's label (snippet group). Blank clears it.
    pub fn set_label(&self, id: &str, label: &str) -> Result<()> {
        let hlc = self.stamp();
        let conn = self.conn.lock().expect("store mutex poisoned");
        conn.execute(
            "UPDATE clipboard_items SET label = ?2, updated_at = ?3, hlc = ?4 WHERE id = ?1",
            params![id, label.trim(), now_ms(), hlc],
        )?;
        Ok(())
    }

    /// Set an item's text-expander abbreviation. Blank clears it. Fails when
    /// another live item already uses the same abbreviation, so typing it
    /// always means one thing.
    pub fn set_abbrev(&self, id: &str, abbrev: &str) -> Result<()> {
        let abbrev = abbrev.trim();
        if abbrev.chars().any(char::is_whitespace) || abbrev.chars().count() > 32 {
            bail!("abbreviation must be one word of at most 32 characters");
        }
        let hlc = self.stamp();
        let conn = self.conn.lock().expect("store mutex poisoned");
        if !abbrev.is_empty() {
            let taken: Option<String> = conn
                .query_row(
                    "SELECT id FROM clipboard_items WHERE abbrev = ?1 AND id != ?2 AND is_deleted = 0",
                    params![abbrev, id],
                    |r| r.get(0),
                )
                .optional()?;
            if taken.is_some() {
                bail!("abbreviation already in use");
            }
        }
        conn.execute(
            "UPDATE clipboard_items SET abbrev = ?2, updated_at = ?3, hlc = ?4 WHERE id = ?1",
            params![id, abbrev, now_ms(), hlc],
        )?;
        Ok(())
    }

    /// Live items with an abbreviation, as (abbreviation, id).
    pub fn abbreviations(&self) -> Result<Vec<(String, String)>> {
        let conn = self.conn.lock().expect("store mutex poisoned");
        let mut stmt = conn.prepare(
            "SELECT abbrev, id FROM clipboard_items WHERE abbrev != '' AND is_deleted = 0 \
             ORDER BY updated_at DESC",
        )?;
        let rows = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    /// Soft-delete sensitive items captured before `cutoff_ms` (auto-expiry).
    /// Favorites and pinned items are kept. Tombstones carry a fresh HLC so the
    /// removal reaches peers. Returns the number of items expired.
    pub fn expire_sensitive(&self, cutoff_ms: i64) -> Result<usize> {
        let ids = {
            let conn = self.conn.lock().expect("store mutex poisoned");
            collect_ids(
                &conn,
                "SELECT id FROM clipboard_items WHERE is_sensitive = 1 AND is_deleted = 0 \
                 AND is_favorite = 0 AND is_pinned = 0 AND created_at < ?1",
                params![cutoff_ms],
            )?
        };
        for id in &ids {
            self.delete(id)?;
        }
        Ok(ids.len())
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
                    i.secret_kind, i.is_pinned, c.html, c.ocr_text, i.label, i.abbrev \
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
                    ocr_text: r.get(15)?,
                    label: r.get(16)?,
                    abbrev: r.get(17)?,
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
        // All or nothing: a half-merged row would already carry the new stamp and be
        // skipped the next time a peer sends it.
        let tx = conn.unchecked_transaction()?;
        match local {
            Some(local_hlc) if local_hlc >= row.hlc => return Ok(false),
            Some(_) => {
                let updated = parse_wall(&row.hlc).unwrap_or(0) as i64;
                tx.execute(
                    "UPDATE clipboard_items \
                     SET is_favorite = ?2, is_pinned = ?6, is_deleted = ?3, updated_at = ?4, hlc = ?5, label = ?7, abbrev = ?8 \
                     WHERE id = ?1",
                    params![row.id, row.is_favorite, row.is_deleted, updated, row.hlc, row.is_pinned, row.label, row.abbrev],
                )?;
                // OCR text is filled in after capture, so a later stamp may be
                // the first to carry it.
                if row.ocr_text.is_some() {
                    tx.execute(
                        "UPDATE clipboard_content SET ocr_text = ?2 WHERE item_id = ?1",
                        params![row.id, row.ocr_text],
                    )?;
                    reindex(&tx, &row.id)?;
                }
            }
            None => {
                let created = row.created_at;
                tx.execute(
                    "INSERT INTO clipboard_items \
                     (id, content_hash, kind, preview_text, source_app, is_favorite, \
                      is_sensitive, secret_kind, is_deleted, created_at, updated_at, hlc, is_pinned, label, abbrev) \
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10, ?11, ?12, ?13, ?14)",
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
                        row.label,
                        row.abbrev,
                    ],
                )?;
                tx.execute(
                    "INSERT INTO clipboard_content (item_id, plain_text, image_png, html, ocr_text) \
                     VALUES (?1, ?2, ?3, ?4, ?5)",
                    params![row.id, row.plain_text, row.image_png, row.html, row.ocr_text],
                )?;
                reindex(&tx, &row.id)?;
            }
        }
        tx.commit()?;
        Ok(true)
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

    /// The cached icon of a source app, if one was saved.
    pub fn app_icon(&self, app: &str) -> Result<Option<Vec<u8>>> {
        let conn = self.conn.lock().expect("store mutex poisoned");
        Ok(conn
            .query_row("SELECT png FROM app_icons WHERE app = ?1", params![app], |r| r.get(0))
            .optional()?)
    }

    /// Save (or replace) the icon of a source app.
    pub fn set_app_icon(&self, app: &str, png: &[u8]) -> Result<()> {
        let conn = self.conn.lock().expect("store mutex poisoned");
        conn.execute(
            "INSERT INTO app_icons (app, png) VALUES (?1, ?2) \
             ON CONFLICT(app) DO UPDATE SET png = excluded.png",
            params![app, png],
        )?;
        Ok(())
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
fn distinct_strings(conn: &Connection, sql: &str) -> Result<Vec<String>> {
    let mut stmt = conn.prepare(sql)?;
    let rows = stmt.query_map([], |r| r.get(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

/// The apps live items came from (snippets aside), sorted.
fn distinct_apps(conn: &Connection) -> Result<Vec<String>> {
    distinct_strings(
        conn,
        "SELECT DISTINCT source_app FROM clipboard_items \
         WHERE is_deleted = 0 AND source_app IS NOT NULL AND source_app NOT IN ('', 'snippet') \
         ORDER BY source_app",
    )
}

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

/// Hard-delete items by id (content cascades via FK; the search index has no FK
/// so it is cleaned explicitly). Duplicate ids are harmless — a second delete no-ops.
fn hard_delete(conn: &Connection, ids: &[String]) -> Result<usize> {
    let tx = conn.unchecked_transaction()?;
    let mut removed = 0;
    for id in ids {
        removed += tx.execute("DELETE FROM clipboard_items WHERE id = ?1", params![id])?;
        unindex_item(&tx, id)?;
    }
    tx.commit()?;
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
        -- Source-app icons (PNG) for the source filter. Local only, not synced.
        CREATE TABLE IF NOT EXISTS app_icons (
            app TEXT PRIMARY KEY,
            png BLOB NOT NULL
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
    // OCR text for image items, and a user label (snippet group).
    let _ = conn.execute("ALTER TABLE clipboard_content ADD COLUMN ocr_text TEXT", []);
    let _ = conn.execute(
        "ALTER TABLE clipboard_items ADD COLUMN label TEXT NOT NULL DEFAULT ''",
        [],
    );
    // Text-expander abbreviation for snippets.
    let _ = conn.execute(
        "ALTER TABLE clipboard_items ADD COLUMN abbrev TEXT NOT NULL DEFAULT ''",
        [],
    );
    // Matches the list order (pinned, favorite, newest) so opening the overlay
    // reads the first page instead of sorting every row. Created after the
    // ALTERs above because older dbs only gain is_pinned there.
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_items_order \
         ON clipboard_items(is_deleted, is_pinned, is_favorite, updated_at)",
        [],
    )?;
    // Lists the source apps (filter and search) without reading every row.
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_items_source ON clipboard_items(is_deleted, source_app)",
        [],
    )?;
    // The few items with a group or abbreviation, for searching those.
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_items_named ON clipboard_items(label, abbrev) \
         WHERE (label != '' OR abbrev != '')",
        [],
    )?;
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
    // Search index (FTS5, bundled with rusqlite): `search_docs` numbers the
    // items, `search_words` holds words and single CJK characters (see
    // [`segment_fts`]), `search_grams` holds three-letter pieces so the middle
    // of a word matches too. Neither keeps a copy of the text. Soft-deleted
    // items stay indexed and are filtered at query time.
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS search_docs (
            doc     INTEGER PRIMARY KEY,
            item_id TEXT NOT NULL UNIQUE,
            grams   INTEGER NOT NULL DEFAULT 1
        );
        CREATE INDEX IF NOT EXISTS idx_docs_pending ON search_docs(doc) WHERE grams = 0;
        CREATE VIRTUAL TABLE IF NOT EXISTS search_words
            USING fts5(body, content = '', contentless_delete = 1, tokenize = 'unicode61');
        CREATE VIRTUAL TABLE IF NOT EXISTS search_grams
            USING fts5(body, content = '', contentless_delete = 1, tokenize = 'trigram');",
    )?;
    let fts_version: Option<String> = conn
        .query_row(
            "SELECT value FROM sync_meta WHERE key = 'fts_index'",
            [],
            |r| r.get(0),
        )
        .optional()?;
    if fts_version.as_deref() != Some(FTS_INDEX_VERSION) {
        // One transaction: a single commit instead of one per row (a large
        // history otherwise stalls the first launch after upgrade), and a crash
        // mid-rebuild leaves the old index and marker intact.
        let tx = conn.unchecked_transaction()?;
        rebuild_fts(&tx)?;
        tx.execute(
            "INSERT INTO sync_meta (key, value) VALUES ('fts_index', ?1) \
             ON CONFLICT(key) DO UPDATE SET value = ?1",
            params![FTS_INDEX_VERSION],
        )?;
        tx.commit()?;
    }
    Ok(device_id)
}

/// Bump when the indexed text shape changes so existing databases rebuild.
const FTS_INDEX_VERSION: &str = "words-grams-v1";

/// How long [`Store::index_pending`] may keep the database to itself.
const INDEX_SLICE: Duration = Duration::from_millis(100);

/// Reindex every row's words. [`Store::index_pending`] adds what would hold up
/// the start: the grams, which take several times longer, and the OCR text, which
/// sits behind the image in its row. Also drops the index earlier versions used;
/// an older app opening this database builds its own again.
fn rebuild_fts(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "DROP TABLE IF EXISTS clipboard_fts;
         DELETE FROM search_docs;
         INSERT INTO search_words(search_words) VALUES ('delete-all');
         INSERT INTO search_grams(search_grams) VALUES ('delete-all');",
    )?;
    let mut stmt = conn.prepare(
        "SELECT i.id, i.kind, i.preview_text, c.plain_text \
         FROM clipboard_items i JOIN clipboard_content c ON c.item_id = i.id",
    )?;
    let mut rows = stmt.query([])?;
    while let Some(r) = rows.next()? {
        let (id, kind, preview): (String, String, String) = (r.get(0)?, r.get(1)?, r.get(2)?);
        let plain: Option<String> = r.get(3)?;
        index_words(conn, &id, &index_text(&kind, &preview, plain.as_deref(), None), false)?;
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

/// Text indexed for one item. The preview of a text item only repeats its text.
fn index_text(kind: &str, preview: &str, plain: Option<&str>, ocr: Option<&str>) -> String {
    let preview = if plain.is_some() && matches!(kind, "text" | "url") { None } else { Some(preview) };
    [preview, plain, ocr].into_iter().flatten().collect::<Vec<_>>().join("\n")
}

/// Add an item that is not in the search index yet.
fn index_item(conn: &Connection, id: &str, text: &str) -> Result<()> {
    let doc = index_words(conn, id, text, true)?;
    index_grams(conn, doc, text)
}

/// Number an item and index its words. `grams` says whether its grams follow
/// right away or are left to [`Store::index_pending`].
fn index_words(conn: &Connection, id: &str, text: &str, grams: bool) -> Result<i64> {
    conn.prepare_cached("INSERT INTO search_docs (item_id, grams) VALUES (?1, ?2)")?
        .execute(params![id, grams])?;
    let doc = conn.last_insert_rowid();
    add_words(conn, doc, text)?;
    Ok(doc)
}

fn add_words(conn: &Connection, doc: i64, text: &str) -> Result<()> {
    conn.prepare_cached("INSERT INTO search_words (rowid, body) VALUES (?1, ?2)")?
        .execute(params![doc, segment_fts(start_of(text, MAX_WORDS_TEXT))])?;
    Ok(())
}

/// Bytes of one item that are searchable. The list waits while an item is
/// indexed, which took seconds for a copied log of tens of megabytes.
const MAX_WORDS_TEXT: usize = 4 << 20;
/// The same for grams, slower to write: past this point only words and their
/// starts match.
const MAX_GRAMS_TEXT: usize = 1 << 20;

/// The first `max` bytes of a text, less a character cut in half.
fn start_of(text: &str, max: usize) -> &str {
    let mut end = text.len().min(max);
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

fn index_grams(conn: &Connection, doc: i64, text: &str) -> Result<()> {
    conn.prepare_cached("INSERT INTO search_grams (rowid, body) VALUES (?1, ?2)")?
        .execute(params![doc, start_of(text, MAX_GRAMS_TEXT)])?;
    Ok(())
}

/// `has_text(field, word)` for queries: whether a field contains a lowercase
/// word. SQLite's own LIKE ignores case for ASCII letters only.
fn add_has_text(conn: &Connection) -> Result<()> {
    conn.create_scalar_function(
        "has_text",
        2,
        FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_DETERMINISTIC,
        |ctx| Ok(ctx.get::<String>(0)?.to_lowercase().contains(ctx.get_raw(1).as_str()?)),
    )?;
    Ok(())
}

fn unindex_item(conn: &Connection, id: &str) -> Result<()> {
    let doc: Option<i64> = conn
        .query_row("SELECT doc FROM search_docs WHERE item_id = ?1", params![id], |r| r.get(0))
        .optional()?;
    if let Some(doc) = doc {
        conn.execute("DELETE FROM search_words WHERE rowid = ?1", params![doc])?;
        conn.execute("DELETE FROM search_grams WHERE rowid = ?1", params![doc])?;
        conn.execute("DELETE FROM search_docs WHERE doc = ?1", params![doc])?;
    }
    Ok(())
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

/// One word of a search and the index lookups that find it.
struct Term {
    text: String,
    /// `search_words` query: the word as a prefix, or a CJK run as a phrase of
    /// single characters, so `预算` matches the middle of `明天开会讨论预算` and
    /// not those characters scattered apart.
    words: Option<String>,
    /// `search_grams` query: the word anywhere, from three characters up.
    grams: Option<String>,
}

impl Term {
    /// Quoting neutralises FTS5 operator syntax, so arbitrary input can't produce
    /// a query error.
    fn parse(raw: &str) -> Term {
        let raw = raw.replace('\0', "");
        let bare = raw.replace(['"', '*'], "");
        let text = if bare.is_empty() { raw } else { bare };
        let quoted = |s: &str| format!("\"{}\"", s.replace('"', "\"\""));
        // FTS5 splits the phrase the way it split the indexed text, so accents
        // typed as separate marks and punctuation come out the same.
        let words = text.chars().any(char::is_alphanumeric).then(|| quoted(&segment_fts(&text)) + "*");
        // A run of CJK characters is already found anywhere by the word index.
        let all_cjk = words.is_some() && text.chars().all(|c| is_cjk(c) || !c.is_alphanumeric());
        let grams = (!all_cjk && text.chars().count() >= 3).then(|| quoted(&text));
        Term { text, words, grams }
    }

    /// False for one or two symbols or an emoji, which the index can't look up.
    fn indexed(&self) -> bool {
        self.words.is_some() || self.grams.is_some()
    }

    /// Whether the word names this source app: from its start, or anywhere from
    /// three characters up ("code" finds "VSCode").
    fn names_app(&self, source: &str) -> bool {
        let name = app_name(source).to_lowercase();
        let word = self.text.to_lowercase();
        match word.chars().count() {
            0 | 1 => false,
            2 => name.starts_with(&word),
            _ => name.contains(&word),
        }
    }
}

/// The app name the UI shows: "Code.exe" is "Code", "com.microsoft.VSCode" is
/// "VSCode". Keep in step with `appName` in the frontend's `lib/smart.ts`.
fn app_name(source: &str) -> &str {
    let base = match source.len().checked_sub(4).and_then(|n| source.split_at_checked(n)) {
        Some((name, ext)) if ext.eq_ignore_ascii_case(".exe") => name,
        _ => source,
    };
    let parts: Vec<&str> = base.split('.').collect();
    let bundle_id = parts.len() >= 3
        && parts.iter().all(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'));
    if bundle_id { parts[parts.len() - 1] } else { base }
}

/// Column list every [`Record`] query selects, in [`row_to_record`] order.
const RECORD_COLS: &str = "i.id, i.content_hash, i.kind, i.preview_text, c.plain_text, \
     c.image_png IS NOT NULL, i.source_app, i.is_favorite, i.is_pinned, i.is_sensitive, \
     i.created_at, i.updated_at, i.secret_kind, c.html IS NOT NULL, c.ocr_text, i.label, i.abbrev";

/// Rebuild an item's search entry from its current text and OCR text.
fn reindex(conn: &Connection, id: &str) -> Result<()> {
    unindex_item(conn, id)?;
    if let Some((text, _)) = item_text(conn, id)? {
        index_item(conn, id, &text)?;
    }
    Ok(())
}

/// The text to index for a stored item, and whether some of it is OCR text.
fn item_text(conn: &Connection, id: &str) -> Result<Option<(String, bool)>> {
    let text = conn
        .query_row(
            "SELECT i.kind, i.preview_text, c.plain_text, c.ocr_text FROM clipboard_items i \
             JOIN clipboard_content c ON c.item_id = i.id WHERE i.id = ?1",
            params![id],
            |r| {
                let (kind, preview): (String, String) = (r.get(0)?, r.get(1)?);
                let (plain, ocr): (Option<String>, Option<String>) = (r.get(2)?, r.get(3)?);
                Ok((index_text(&kind, &preview, plain.as_deref(), ocr.as_deref()), ocr.is_some()))
            },
        )
        .optional()?;
    Ok(text)
}

fn fetch(conn: &Connection, id: &str) -> Result<Record> {
    let rec = conn.query_row(
        &format!(
            "SELECT {RECORD_COLS} \
             FROM clipboard_items i JOIN clipboard_content c ON c.item_id = i.id \
             WHERE i.id = ?1"
        ),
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
        ocr_text: r.get(14)?,
        label: r.get(15)?,
        abbrev: r.get(16)?,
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
    fn filters_narrow_the_list_and_search_before_the_limit() {
        let s = mem();
        let add = |text: &str, app: &str, sensitive: bool| {
            s.insert(&ClipItem::from_text(text).unwrap(), Some(app), sensitive, "").unwrap()
        };
        let old = add("note oldest", "Code.exe", false);
        add("https://note.example", "chrome.exe", false);
        add("note secret", "chrome.exe", true);
        let gone = add("note gone", "gone.exe", false);
        s.delete(&gone.id).unwrap();
        s.set_label(&old.id, "work").unwrap();
        s.toggle_favorite(&old.id).unwrap();

        let app = |a: &str| ItemFilter { source_app: Some(a.into()), ..Default::default() };
        for query in ["", "note"] {
            let count = |f: ItemFilter| s.search_filtered(query, &f, 100).unwrap().len();
            assert_eq!(count(ItemFilter::default()), 3);
            assert_eq!(count(ItemFilter { kind: Some("url".into()), ..Default::default() }), 1);
            assert_eq!(count(ItemFilter { sensitive: true, ..Default::default() }), 1);
            assert_eq!(count(ItemFilter { favorite: true, ..Default::default() }), 1);
            assert_eq!(count(ItemFilter { label: Some("work".into()), ..Default::default() }), 1);
            assert_eq!(count(app("chrome.exe")), 2);
            // The limit counts matches, not rows looked at.
            assert_eq!(s.search_filtered(query, &app("chrome.exe"), 1).unwrap().len(), 1);
        }

        let sources = s.sources().unwrap();
        assert_eq!(sources.apps, ["Code.exe", "chrome.exe"]);
        assert_eq!(sources.labels, ["work"]);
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
            let img = s
                .insert(&ClipItem::from_png(vec![1, 2, 3], 1, 1), None, false, "")
                .unwrap();
            s.set_ocr_text(&img.id, "扫描发票合计 subtotal").unwrap();
            // Put back what v1.0.0 left on disk: its own index and marker.
            {
                let conn = s.conn.lock().unwrap();
                conn.execute_batch(
                    "DROP TABLE search_docs; DROP TABLE search_words; DROP TABLE search_grams;
                     CREATE VIRTUAL TABLE clipboard_fts
                        USING fts5(item_id UNINDEXED, body, tokenize = 'unicode61');
                     INSERT INTO clipboard_fts (item_id, body)
                        SELECT id, preview_text FROM clipboard_items;
                     UPDATE sync_meta SET value = 'cjk-chars-v1' WHERE key = 'fts_index';",
                )
                .unwrap();
            }
            rec.id
        };
        let s = Store::open(&path).unwrap();
        let hits = s.search("预算", 10).unwrap();
        assert_eq!(hits.len(), 1, "rebuilt index matches");
        assert_eq!(hits[0].id, id);
        // OCR text and middles of words arrive in batches; a restart picks up
        // where it stopped.
        assert!(s.search("total", 10).unwrap().is_empty());
        assert!(s.index_pending(1).unwrap());
        assert_eq!(s.search("发票", 10).unwrap().len(), 1, "OCR text survives the rebuild");
        assert_eq!(s.search("total", 10).unwrap().len(), 1);
        drop(s);
        let s = Store::open(&path).unwrap();
        assert!(s.index_pending(1).unwrap());
        assert!(!s.index_pending(1).unwrap());
        assert_eq!(s.search("预算", 10).unwrap().len(), 1);
        drop(s);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn search_finds_the_middle_of_a_word() {
        let s = mem();
        s.insert(&ClipItem::from_text("const relTime = clipboard").unwrap(), None, false, "")
            .unwrap();
        for q in ["time", "Time", "board", "rel", "lTi", "time board", "= clip"] {
            assert_eq!(s.search(q, 10).unwrap().len(), 1, "{q}");
        }
        assert!(s.search("time zebra", 10).unwrap().is_empty(), "every word has to match");
        assert!(s.search("im", 10).unwrap().is_empty(), "two letters match a word's start only");
        // Many words, as when a paragraph is pasted into the search box.
        assert_eq!(s.search(&"time ".repeat(500), 10).unwrap().len(), 1);
    }

    #[test]
    fn search_covers_group_abbreviation_and_app() {
        let s = mem();
        let add = |text: &str, app: &str| {
            s.insert(&ClipItem::from_text(text).unwrap(), Some(app), false, "").unwrap().id
        };
        let ids = |q: &str| s.search(q, 10).unwrap().into_iter().map(|r| r.id).collect::<Vec<_>>();
        let snippet = add("12 Main St", "snippet");
        s.set_label(&snippet, "客户 100%").unwrap();
        s.set_abbrev(&snippet, ";addr").unwrap();
        assert_eq!(ids("客户"), [snippet.clone()]);
        assert_eq!(ids("100%"), [snippet.clone()]);
        assert_eq!(ids("addr"), [snippet.clone()]);
        assert!(ids("snippet").is_empty(), "the snippet marker is not an app");

        let about_code = add("code review notes", "chrome.exe");
        std::thread::sleep(std::time::Duration::from_millis(2));
        let from_code = add("预算表", "Code.exe");
        let from_bundle = add("todo", "com.microsoft.VSCode");
        // Text matches first, although the others are newer.
        assert_eq!(ids("code")[0], about_code);
        assert_eq!(ids("code").len(), 3);
        // The app name narrows a search for text.
        assert_eq!(ids("code 预算"), [from_code.clone()]);
        assert_eq!(ids("预算 code"), [from_code]);
        assert!(ids("microsoft").is_empty(), "only the shown name counts");
        assert!(ids("exe").is_empty());
        assert_eq!(ids("vscode"), [from_bundle.clone()]);
        s.delete(&from_bundle).unwrap();
        assert!(ids("vscode").is_empty());
    }

    #[test]
    fn symbols_alone_do_not_list_everything() {
        let s = mem();
        let add = |text: &str| s.insert(&ClipItem::from_text(text).unwrap(), None, false, "").unwrap().id;
        let ids = |q: &str| s.search(q, 10).unwrap().into_iter().map(|r| r.id).collect::<Vec<_>>();
        let arrow = add("items.map(x => x.id)");
        let thumb = add("好的 👍");
        let snippet = add("plain");
        s.set_label(&snippet, "🔑").unwrap();
        s.set_abbrev(&snippet, ";;").unwrap();
        assert_eq!(ids("=>"), [arrow.clone()]);
        assert_eq!(ids("👍"), [thumb]);
        assert_eq!(ids("🔑"), [snippet.clone()]);
        assert_eq!(ids(";;"), [snippet]);
        for q in ["§", "\"", "**", "\"\"\"\"", "\u{301}"] {
            assert!(ids(q).is_empty(), "{q}");
        }
        assert_eq!(ids("x => id"), [arrow], "beside words, symbols are left out");
        assert_eq!(ids("  ").len(), 3);
    }

    #[test]
    fn search_ignores_case_and_accent_encoding() {
        let s = mem();
        let add = |text: &str| s.insert(&ClipItem::from_text(text).unwrap(), None, false, "").unwrap().id;
        let ids = |q: &str| s.search(q, 10).unwrap().into_iter().map(|r| r.id).collect::<Vec<_>>();
        let grouped = add("one");
        s.set_label(&grouped, "Работа").unwrap();
        s.set_abbrev(&grouped, "Übers").unwrap();
        assert_eq!(ids("работа"), [grouped.clone()]);
        assert_eq!(ids("БОТ"), [grouped.clone()]);
        assert_eq!(ids("übers"), [grouped]);
        let composed = add("mon r\u{e9}sum\u{e9} 2026");
        assert_eq!(ids("re\u{301}sume\u{301}"), [composed.clone()]);
        assert_eq!(ids("r\u{e9}sum\u{e9}"), [composed]);
        let decomposed = add("cafe\u{301} noir");
        assert_eq!(ids("caf\u{e9}"), [decomposed]);
    }

    #[test]
    fn a_failed_index_write_leaves_nothing_behind() {
        let s = mem();
        let img = s.insert(&ClipItem::from_png(vec![1, 2, 3], 1, 1), None, false, "").unwrap();
        let row = SyncRow { id: "peer".into(), content_hash: "h".into(), ..s.changes_since(None).unwrap().pop().unwrap() };
        let sql = |q: &str| s.conn.lock().unwrap().execute_batch(q).unwrap();
        sql("ALTER TABLE search_grams RENAME TO away");
        let text = ClipItem::from_text("hello").unwrap();
        assert!(s.insert(&text, None, false, "").is_err());
        assert!(s.merge(&row).is_err());
        assert!(s.set_ocr_text(&img.id, "invoice").is_err());
        assert!(s.clear(false).is_err());
        sql("ALTER TABLE away RENAME TO search_grams");
        let left = s.list(10).unwrap();
        assert_eq!(left.len(), 1);
        assert_eq!(left[0].ocr_text, None);
        // Trying again works and is searchable.
        s.insert(&text, None, false, "").unwrap();
        assert_eq!(s.search("hello", 10).unwrap().len(), 1);
        assert!(s.merge(&row).unwrap());
    }

    #[test]
    fn pending_index_skips_an_unreadable_item() {
        let s = mem();
        let good = s.insert(&ClipItem::from_text("subtotal").unwrap(), None, false, "").unwrap();
        let bad = s.insert(&ClipItem::from_text("broken").unwrap(), None, false, "").unwrap();
        s.conn
            .lock()
            .unwrap()
            .execute_batch(&format!(
                "UPDATE clipboard_content SET plain_text = CAST(x'ff' AS TEXT) WHERE item_id = '{}';
                 DELETE FROM search_grams; UPDATE search_docs SET grams = 0;",
                bad.id
            ))
            .unwrap();
        assert!(s.search("total", 10).unwrap().is_empty());
        assert!(!s.index_pending(10).unwrap());
        assert_eq!(s.search("total", 10).unwrap()[0].id, good.id);
    }

    #[test]
    fn huge_text_is_found_by_word_past_the_gram_limit() {
        let s = mem();
        // Three-byte characters, so the limit falls inside one.
        let text = format!("firstword {} lastword", "预".repeat(MAX_GRAMS_TEXT / 3 + 10));
        s.insert(&ClipItem::from_text(&text).unwrap(), None, false, "").unwrap();
        for (q, n) in [("firstword", 1), ("rstwo", 1), ("lastword", 1), ("astwo", 0)] {
            assert_eq!(s.search(q, 10).unwrap().len(), n, "{q}");
        }
    }

    #[test]
    fn since_filter_goes_by_last_use() {
        let s = mem();
        let old = s.insert(&ClipItem::from_text("old note").unwrap(), None, false, "").unwrap();
        s.conn
            .lock()
            .unwrap()
            .execute("UPDATE clipboard_items SET updated_at = 1000 WHERE id = ?1", params![old.id])
            .unwrap();
        s.insert(&ClipItem::from_text("new note").unwrap(), None, false, "").unwrap();
        let filter = ItemFilter { since: Some(2000), ..Default::default() };
        for q in ["", "note"] {
            let rows = s.search_filtered(q, &filter, 10).unwrap();
            assert_eq!(rows.len(), 1);
            assert_eq!(rows[0].preview_text, "new note");
        }
    }

    #[test]
    fn pruned_items_leave_the_index() {
        let s = mem();
        for i in 0..3 {
            s.insert(&ClipItem::from_text(&format!("gone{i}")).unwrap(), None, false, "").unwrap();
        }
        s.prune(Some(1), None).unwrap();
        let docs: i64 = s
            .conn
            .lock()
            .unwrap()
            .query_row("SELECT count(*) FROM search_docs", [], |r| r.get(0))
            .unwrap();
        assert_eq!(docs, 1);
        assert_eq!(s.search("gone", 10).unwrap().len(), 1);
        assert_eq!(s.search("one", 10).unwrap().len(), 1);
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
    fn ocr_text_is_searchable_and_syncs() {
        let s = mem();
        let img = s
            .insert(&ClipItem::from_png(vec![1, 2, 3], 1, 1), None, false, "")
            .unwrap();
        s.set_ocr_text(&img.id, "本月发票合计").unwrap();
        assert_eq!(s.search("发票", 100).unwrap().len(), 1, "CJK is found mid-sentence");
        s.set_ocr_text(&img.id, "invoice total").unwrap();
        assert!(s.search("发票", 100).unwrap().is_empty(), "replaced text is gone");
        let hits = s.search("invoice", 100).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].ocr_text.as_deref(), Some("invoice total"));

        // A peer that already holds the image picks the text up on merge.
        let peer = mem();
        let mut row = s.changes_since(None).unwrap().pop().unwrap();
        row.ocr_text = None;
        peer.merge(&row).unwrap();
        assert!(peer.search("invoice", 100).unwrap().is_empty());
        let mut later = s.changes_since(None).unwrap().pop().unwrap();
        later.hlc = tok(u64::MAX);
        assert!(peer.merge(&later).unwrap());
        assert_eq!(peer.search("invoice", 100).unwrap().len(), 1);
    }

    #[test]
    fn label_persists_and_syncs() {
        let s = mem();
        let r = s
            .insert(&ClipItem::from_text("addr").unwrap(), Some("snippet"), false, "")
            .unwrap();
        s.set_label(&r.id, "  Work ").unwrap();
        assert_eq!(s.list(10).unwrap()[0].label, "Work");
        let peer = mem();
        peer.merge(&s.changes_since(None).unwrap().pop().unwrap()).unwrap();
        assert_eq!(peer.list(10).unwrap()[0].label, "Work");
    }

    #[test]
    fn abbrev_is_unique_and_syncs() {
        let s = mem();
        let a = s
            .insert(&ClipItem::from_text("12 Main St").unwrap(), Some("snippet"), false, "")
            .unwrap();
        let b = s
            .insert(&ClipItem::from_text("hello").unwrap(), Some("snippet"), false, "")
            .unwrap();
        s.set_abbrev(&a.id, " ;addr ").unwrap();
        assert!(s.set_abbrev(&b.id, ";addr").is_err());
        assert!(s.set_abbrev(&b.id, "two words").is_err());
        assert_eq!(s.abbreviations().unwrap(), vec![(";addr".to_string(), a.id.clone())]);
        let peer = mem();
        for row in s.changes_since(None).unwrap() {
            peer.merge(&row).unwrap();
        }
        assert_eq!(peer.abbreviations().unwrap().len(), 1);
        assert_eq!(s.get(&a.id).unwrap().unwrap().abbrev, ";addr");
        // A deleted snippet frees its abbreviation.
        s.delete(&a.id).unwrap();
        assert!(s.abbreviations().unwrap().is_empty());
        s.set_abbrev(&b.id, ";addr").unwrap();
    }

    #[test]
    fn expire_sensitive_spares_recent_and_kept_items() {
        let s = mem();
        let secret = s
            .insert(&ClipItem::from_text("tok1").unwrap(), None, true, "key")
            .unwrap();
        let kept = s
            .insert(&ClipItem::from_text("tok2").unwrap(), None, true, "key")
            .unwrap();
        s.toggle_favorite(&kept.id).unwrap();
        s.insert(&ClipItem::from_text("plain").unwrap(), None, false, "")
            .unwrap();
        assert_eq!(s.expire_sensitive(0).unwrap(), 0, "nothing older than epoch");
        assert_eq!(s.expire_sensitive(i64::MAX).unwrap(), 1);
        let ids: Vec<_> = s.list(10).unwrap().into_iter().map(|r| r.id).collect();
        assert!(!ids.contains(&secret.id));
        assert_eq!(ids.len(), 2);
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
    fn app_icons_round_trip_and_replace() {
        let s = mem();
        assert_eq!(s.app_icon("Code.exe").unwrap(), None);
        s.set_app_icon("Code.exe", b"one").unwrap();
        s.set_app_icon("Code.exe", b"two").unwrap();
        assert_eq!(s.app_icon("Code.exe").unwrap().as_deref(), Some(&b"two"[..]));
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
