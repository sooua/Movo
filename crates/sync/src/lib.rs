//! LAN peer sync for Movo phase 5, step 3. An [`iroh`] QUIC node exchanges the
//! encrypted record log with another device over a single bidirectional stream.
//!
//! Protocol (pull-flavoured, but both directions converge in one round trip):
//!   1. dialer opens a bi-stream and pushes every local row newer than its
//!      watermark for that peer, each row `bincode`d then sealed under the shared
//!      [`GroupKey`] (per-row, so one corrupt row can't poison the batch);
//!   2. listener decrypts + merges (LWW by HLC), then replies with *its* rows
//!      newer than the watermark it held for the dialer — computed **before** the
//!      incoming merge so it never echoes back what it just received;
//!   3. dialer decrypts + merges the reply.
//!
//! [`Store::merge`] is idempotent and LWW, so over-sending is harmless and state
//! converges regardless of who dials.
//!
//! Scope (step 3): the [`sync_with`](SyncNode::sync_with) / [`serve`](SyncNode::serve)
//! primitives only. mDNS discovery + a periodic auto-dial loop land in step 5.

pub mod keys;
pub mod pairing;
pub use keys::KeyState;
pub use pairing::{join, HostGrant, JoinerHello, PairingHost, PeerInfo};

use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};

use anyhow::Result;
use iroh::{
    endpoint::{presets, Incoming, RecvStream, RelayMode, SendStream},
    Endpoint, EndpointAddr, EndpointId, SecretKey,
};
use movo_store::{Store, SyncRow};
use serde::{Deserialize, Serialize};

/// ALPN handshake tag: pins this wire protocol version. Also doubles as the AEAD
/// associated data, binding every sealed row to this protocol label.
const ALPN: &[u8] = b"movo/sync/2";

/// Cap on a single sync payload we'll read into memory. Generous — a batch can
/// carry many image rows — but bounded so a hostile/buggy peer can't OOM us.
/// ponytail: flat 256 MiB; if huge histories ever sync, stream row-by-row instead.
const MAX_PAYLOAD: usize = 256 * 1024 * 1024;

/// A running sync node. Cheap to [`Clone`] (all fields are handles/Arcs): the
/// background accept loop and each connection handler hold their own clone.
#[derive(Clone)]
pub struct SyncNode {
    endpoint: Endpoint,
    store: Arc<Store>,
    /// Shared with the owning app: pairing (set) and revocation (rotate) update
    /// the key/epoch here and the running node picks them up on the next
    /// exchange, which also distributes a newer key to lagging peers.
    keys: Arc<KeyState>,
    /// Per-peer watermark cache: the highest HLC we have merged *from* that peer.
    /// Backed by `sync_meta` (`cursor:<peer>`) so it survives restarts. Used as
    /// the `changes_since` cursor for what we push *to* it — safe because all
    /// rows (local + merged) share one global HLC order.
    ///
    /// ponytail: single watermark, so we re-push our local backlog until the peer
    /// echoes something newer. Correct (merge is idempotent), just chatty.
    recv_cursor: Arc<Mutex<HashMap<EndpointId, String>>>,
    /// Fired whenever an incoming exchange actually changed local state (a row
    /// inserted or updated). The owning app waits on it to refresh its UI live,
    /// so a synced clip appears on the receiver within a beat, not on the next
    /// time it re-queries. See [`merged_signal`](Self::merged_signal).
    merged: Arc<tokio::sync::Notify>,
}

impl SyncNode {
    /// Bind an iroh endpoint on `sk`, enable LAN mDNS discovery, and start the
    /// background accept loop. `store` and `group_key` are shared with every peer
    /// exchange; the key is behind a mutex so the app can rotate it live.
    pub async fn spawn(sk: SecretKey, store: Arc<Store>, keys: Arc<KeyState>) -> Result<Self> {
        // RelayMode::Disabled: LAN-only, no third-party relay (phase-5 decision).
        let endpoint = Endpoint::builder(presets::N0)
            .secret_key(sk)
            .alpns(vec![ALPN.to_vec()])
            .relay_mode(RelayMode::Disabled)
            .bind()
            .await?;
        // mDNS local-network address lookup: publishes our node id ↔ address and
        // resolves peers' node ids, so we can dial by id alone on the LAN.
        match iroh_mdns_address_lookup::MdnsAddressLookup::builder().build(endpoint.id()) {
            Ok(mdns) => {
                if let Ok(services) = endpoint.address_lookup() {
                    services.add(mdns);
                }
            }
            Err(e) => eprintln!("movo-sync: mDNS unavailable, falling back to explicit addrs: {e:#}"),
        }
        let node = SyncNode {
            endpoint,
            store,
            keys,
            recv_cursor: Arc::new(Mutex::new(HashMap::new())),
            merged: Arc::new(tokio::sync::Notify::new()),
        };
        let bg = node.clone();
        tokio::spawn(async move {
            if let Err(e) = bg.serve().await {
                eprintln!("movo-sync: accept loop stopped: {e:#}");
            }
        });
        Ok(node)
    }

    /// [`spawn`](Self::spawn) from a raw 32-byte secret — lets the app bring up a
    /// node without depending on `iroh` types directly.
    pub async fn spawn_from_bytes(
        sk: [u8; 32],
        store: Arc<Store>,
        keys: Arc<KeyState>,
    ) -> Result<Self> {
        Self::spawn(SecretKey::from_bytes(&sk), store, keys).await
    }

    /// This node's dialable address (includes discovered direct/relay paths).
    pub fn endpoint_addr(&self) -> EndpointAddr {
        self.endpoint.addr()
    }

    /// This node's durable iroh node id, as a string — exchanged during pairing
    /// so peers can dial us by id via mDNS.
    pub fn endpoint_id(&self) -> String {
        self.endpoint.id().to_string()
    }

    /// Signal fired after any incoming exchange that changed local state. The
    /// app awaits `.notified()` and refreshes its UI, so synced clips show up on
    /// the receiver live instead of on its next manual re-query.
    pub fn merged_signal(&self) -> Arc<tokio::sync::Notify> {
        self.merged.clone()
    }

    /// Dial a peer by its durable node id string and run one exchange. mDNS
    /// resolves the address; a peer that isn't currently reachable errors and is
    /// skipped by the caller's loop.
    pub async fn sync_peer(&self, endpoint_id: &str) -> Result<()> {
        let id: EndpointId = endpoint_id
            .parse()
            .map_err(|e| anyhow::anyhow!("bad endpoint id {endpoint_id:?}: {e}"))?;
        self.sync_with(EndpointAddr::new(id)).await
    }

    /// Accept loop: one spawned handler per incoming connection. Normally driven
    /// by [`spawn`](Self::spawn) in the background; call directly only if you
    /// built the node some other way (don't run two — they'd race `accept`).
    pub async fn serve(&self) -> Result<()> {
        while let Some(incoming) = self.endpoint.accept().await {
            let node = self.clone();
            tokio::spawn(async move {
                if let Err(e) = node.handle(incoming).await {
                    // Best-effort per-connection sync: log and move on, never
                    // take down the accept loop. (Proper tracing in step 5.)
                    eprintln!("movo-sync: peer exchange failed: {e:#}");
                }
            });
        }
        Ok(())
    }

    /// Dial `peer` and run one full exchange: converge the group key (distribute
    /// a newer one either way), then push local changes and pull theirs.
    pub async fn sync_with(&self, peer: EndpointAddr) -> Result<()> {
        let peer_id = peer.id;
        let conn = self.endpoint.connect(peer, ALPN).await?;
        let (mut send, mut recv) = conn.open_bi().await?;

        // --- key convergence (dialer) ---
        let my_epoch = self.keys.epoch();
        write_frame(&mut send, &my_epoch.to_be_bytes()).await?;
        let offer: KeyOffer = bincode::deserialize(&read_frame(&mut recv).await?)?;
        self.maybe_adopt(offer.epoch, offer.wrapped.as_deref());
        // If we're ahead, hand the peer our key (wrapped to it).
        let ours = if my_epoch > offer.epoch {
            self.keys.wrap_to_peer(&peer_id.to_string()).unwrap_or(None)
        } else {
            None
        };
        write_frame(&mut send, &bincode::serialize(&ours)?).await?;

        // --- row sync (converged key) ---
        let cursor = self.cursor_for(&peer_id);
        write_frame(&mut send, &self.encode_changes(cursor.as_deref())?).await?;
        let reply = read_frame(&mut recv).await?;
        let newest = self.merge_payload(&reply)?;
        self.advance_cursor(peer_id, newest);

        send.finish()?;
        let _ = send.stopped().await;
        Ok(())
    }

    /// Listener side of one exchange (mirrors [`sync_with`]).
    async fn handle(&self, incoming: Incoming) -> Result<()> {
        let conn = incoming.await?;
        let peer_id = conn.remote_id();
        let (mut send, mut recv) = conn.accept_bi().await?;

        // --- key convergence (listener) ---
        let dialer_epoch = read_u64(&read_frame(&mut recv).await?)?;
        let my_epoch = self.keys.epoch();
        let wrapped = if my_epoch > dialer_epoch {
            self.keys.wrap_to_peer(&peer_id.to_string()).unwrap_or(None)
        } else {
            None
        };
        write_frame(
            &mut send,
            &bincode::serialize(&KeyOffer {
                epoch: my_epoch,
                wrapped,
            })?,
        )
        .await?;
        let dialer_wrapped: Option<Vec<u8>> = bincode::deserialize(&read_frame(&mut recv).await?)?;
        self.maybe_adopt(dialer_epoch, dialer_wrapped.as_deref());

        // --- row sync. Compute the reply from the watermark held *before*
        // merging their push, so we don't bounce their own rows back. ---
        let request = read_frame(&mut recv).await?;
        let cursor = self.cursor_for(&peer_id);
        let reply = self.encode_changes(cursor.as_deref())?;
        let newest = self.merge_payload(&request)?;
        self.advance_cursor(peer_id, newest);

        write_frame(&mut send, &reply).await?;
        send.finish()?;
        // Keep the stream alive until the peer has drained the reply.
        let _ = send.stopped().await;
        Ok(())
    }

    /// Adopt a peer's group key if its epoch is newer than ours and it unwraps.
    fn maybe_adopt(&self, epoch: u64, wrapped: Option<&[u8]>) {
        if epoch <= self.keys.epoch() {
            return;
        }
        let Some(w) = wrapped else { return };
        match self.keys.unwrap(w) {
            Ok(key) => {
                if let Err(e) = self.keys.adopt(key, epoch) {
                    eprintln!("movo-sync: adopt rotated key failed: {e:#}");
                }
            }
            Err(e) => eprintln!("movo-sync: could not unwrap peer's rotated key: {e:#}"),
        }
    }

    /// `bincode(Vec<sealed row>)` for every local row with `hlc > cursor`.
    /// Sensitive rows are omitted: PRIVACY.md promises tokens and high-entropy
    /// secrets never leave the device, even to a paired peer. [`Store::merge`]
    /// also refuses to accept one, so an older peer cannot push a secret in.
    fn encode_changes(&self, cursor: Option<&str>) -> Result<Vec<u8>> {
        let rows = self.store.changes_since(cursor)?;
        let key = self.keys.current_key();
        let sealed = rows
            .iter()
            .filter(|row| !row.is_sensitive)
            .map(|row| {
                let raw = bincode::serialize(row)?;
                key.seal(&raw, ALPN)
            })
            .collect::<Result<Vec<Vec<u8>>>>()?;
        Ok(bincode::serialize(&sealed)?)
    }

    /// Decrypt + merge a payload; return the highest HLC of any row we accepted
    /// (for the peer watermark). A single unreadable row is skipped, not fatal.
    fn merge_payload(&self, buf: &[u8]) -> Result<Option<String>> {
        let sealed: Vec<Vec<u8>> = bincode::deserialize(buf)?;
        let key = self.keys.current_key();
        let mut newest: Option<String> = None;
        let mut changed = false;
        for item in sealed {
            let row = match key
                .open(&item, ALPN)
                .and_then(|raw| Ok(bincode::deserialize::<SyncRow>(&raw)?))
            {
                Ok(row) => row,
                Err(e) => {
                    eprintln!("movo-sync: dropped undecodable row: {e:#}");
                    continue;
                }
            };
            let hlc = row.hlc.clone();
            // merge() may return Err on an unknown envelope version — skip such a
            // row without letting its HLC advance our watermark. Ok(true) means
            // local state actually changed (new row or newer version).
            match self.store.merge(&row) {
                Ok(did_change) => changed |= did_change,
                Err(_) => continue,
            }
            if newest.as_deref().is_none_or(|cur| hlc.as_str() > cur) {
                newest = Some(hlc);
            }
        }
        // Wake the app to refresh its UI only when something actually landed.
        if changed {
            self.merged.notify_one();
        }
        Ok(newest)
    }

    fn cursor_for(&self, peer: &EndpointId) -> Option<String> {
        if let Some(c) = self
            .recv_cursor
            .lock()
            .expect("recv_cursor poisoned")
            .get(peer)
            .cloned()
        {
            return Some(c);
        }
        // Cold cache (e.g. just after restart): fall back to the persisted value.
        let persisted = self.store.meta_get(&cursor_key(peer)).ok().flatten();
        if let Some(c) = &persisted {
            self.recv_cursor
                .lock()
                .expect("recv_cursor poisoned")
                .insert(*peer, c.clone());
        }
        persisted
    }

    fn advance_cursor(&self, peer: EndpointId, newest: Option<String>) {
        let Some(newest) = newest else { return };
        let mut cursors = self.recv_cursor.lock().expect("recv_cursor poisoned");
        let slot = cursors.entry(peer).or_default();
        if newest > *slot {
            *slot = newest.clone();
            drop(cursors);
            // Persist so a restart doesn't re-pull the whole backlog.
            let _ = self.store.meta_set(&cursor_key(&peer), &newest);
        }
    }
}

/// `sync_meta` key holding the receive watermark for a given peer.
fn cursor_key(peer: &EndpointId) -> String {
    format!("cursor:{peer}")
}

/// Durable iroh node id string for a 32-byte secret key — the id peers dial via
/// mDNS. Lets the app derive its own id without spawning the node first.
pub fn endpoint_id_of(sk_bytes: &[u8; 32]) -> String {
    SecretKey::from_bytes(sk_bytes).public().to_string()
}

/// A peer's key-convergence offer: its current epoch and, when it is ahead, the
/// group key wrapped to us (age envelope only we can open).
#[derive(Serialize, Deserialize)]
struct KeyOffer {
    epoch: u64,
    wrapped: Option<Vec<u8>>,
}

/// Length-prefixed (u32 BE) frame write over a QUIC stream.
async fn write_frame(send: &mut SendStream, data: &[u8]) -> Result<()> {
    send.write_all(&(data.len() as u32).to_be_bytes()).await?;
    send.write_all(data).await?;
    Ok(())
}

async fn read_frame(recv: &mut RecvStream) -> Result<Vec<u8>> {
    let mut len = [0u8; 4];
    recv.read_exact(&mut len).await?;
    let len = u32::from_be_bytes(len) as usize;
    if len > MAX_PAYLOAD {
        return Err(anyhow::anyhow!("sync frame too large: {len}"));
    }
    let mut buf = vec![0u8; len];
    recv.read_exact(&mut buf).await?;
    Ok(buf)
}

fn read_u64(bytes: &[u8]) -> Result<u64> {
    let arr: [u8; 8] = bytes
        .try_into()
        .map_err(|_| anyhow::anyhow!("expected 8-byte epoch frame"))?;
    Ok(u64::from_be_bytes(arr))
}

#[cfg(test)]
mod tests {
    use std::{
        net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
        time::Duration,
    };

    use base64::Engine;
    use movo_clipboard::ClipItem;
    use movo_crypto::GroupKey;

    use super::*;

    fn new_sk() -> SecretKey {
        let mut bytes = [0u8; 32];
        getrandom::getrandom(&mut bytes).unwrap();
        SecretKey::from_bytes(&bytes)
    }

    /// A node whose `KeyState` starts at epoch 0 with the given founding key
    /// (seeded into the store before load so both peers can share it).
    async fn node(gk: &GroupKey) -> (SyncNode, Arc<Store>, Arc<KeyState>) {
        let store = Arc::new(Store::open(":memory:").unwrap());
        store
            .meta_set(
                "group_key",
                &base64::engine::general_purpose::STANDARD.encode(gk.as_bytes()),
            )
            .unwrap();
        store.meta_set("epoch", "0").unwrap();
        let keys = KeyState::load(store.clone()).unwrap();
        let node = SyncNode::spawn(new_sk(), store.clone(), keys.clone())
            .await
            .unwrap();
        (node, store, keys)
    }

    /// Direct loopback address for the node — avoids mDNS (flaky in CI). Uses the
    /// real bound port with a localhost IP of the matching family.
    fn dial_addr(node: &SyncNode) -> EndpointAddr {
        let bound = node
            .endpoint
            .bound_sockets()
            .into_iter()
            .next()
            .expect("endpoint has a bound socket");
        let ip = if bound.is_ipv4() {
            IpAddr::V4(Ipv4Addr::LOCALHOST)
        } else {
            IpAddr::V6(Ipv6Addr::LOCALHOST)
        };
        EndpointAddr::new(node.endpoint.id()).with_ip_addr(SocketAddr::new(ip, bound.port()))
    }

    async fn sync(dialer: &SyncNode, listener: &SyncNode) {
        tokio::time::timeout(
            Duration::from_secs(10),
            dialer.sync_with(dial_addr(listener)),
        )
        .await
        .expect("sync timed out")
        .expect("sync failed");
    }

    fn text(s: &str) -> ClipItem {
        ClipItem::from_text(s).unwrap()
    }

    #[tokio::test]
    async fn merged_signal_fires_only_on_real_change() {
        let gk = GroupKey::generate();
        let (a, a_store, _ka) = node(&gk).await;
        let (b, b_store, _kb) = node(&gk).await;
        let b_sig = b.merged_signal();

        // A inserts, then A dials B → B merges a genuinely new row → B's
        // merged signal fires (permit is stored, so notified() resolves now).
        a_store.insert(&text("live clip"), None, false, "").unwrap();
        sync(&a, &b).await;
        tokio::time::timeout(Duration::from_secs(2), b_sig.notified())
            .await
            .expect("receiver notified when a new row lands");
        assert_eq!(b_store.list(100).unwrap().len(), 1);

        // Sync again with nothing new: B re-receives the same row (LWW no-op),
        // so no state changes and the signal must stay silent.
        sync(&a, &b).await;
        let silent = tokio::time::timeout(Duration::from_millis(300), b_sig.notified()).await;
        assert!(silent.is_err(), "no notification when nothing changed");
    }

    #[tokio::test]
    async fn insert_favorite_and_tombstone_converge() {
        let gk = GroupKey::generate();
        let (a, a_store, _ka) = node(&gk).await;
        let (b, b_store, _kb) = node(&gk).await;

        // A inserts → dial B → row appears on B.
        let rec = a_store.insert(&text("hello from A"), None, false, "").unwrap();
        sync(&a, &b).await;
        let on_b = b_store.list(100).unwrap();
        assert_eq!(on_b.len(), 1);
        assert_eq!(on_b[0].id, rec.id);
        assert_eq!(on_b[0].preview_text, "hello from A");

        // B favorites the shared row → dial A → favorite converges to A.
        b_store.toggle_favorite(&rec.id).unwrap();
        sync(&b, &a).await;
        assert!(a_store.list(100).unwrap()[0].is_favorite);

        // A soft-deletes → dial B → row hidden on B (tombstone propagated).
        a_store.delete(&rec.id).unwrap();
        sync(&a, &b).await;
        assert!(b_store.list(100).unwrap().is_empty());
    }

    #[tokio::test]
    async fn lww_higher_hlc_wins() {
        let gk = GroupKey::generate();
        let (a, a_store, _ka) = node(&gk).await;
        let (b, b_store, _kb) = node(&gk).await;

        let rec = a_store.insert(&text("shared"), None, false, "").unwrap();
        sync(&a, &b).await; // both hold the row

        // A favorites (older HLC); B then un-favorites. B merged A's clock during
        // the first sync, so B's later stamp is strictly greater → B wins LWW.
        a_store.toggle_favorite(&rec.id).unwrap();
        sync(&a, &b).await; // push A's favorite=true to B first
        b_store.toggle_favorite(&rec.id).unwrap(); // now false, newer HLC

        // Converge both ways; the newer (un-favorite) state must hold on both.
        sync(&b, &a).await;
        sync(&a, &b).await;
        assert!(
            !a_store.list(100).unwrap()[0].is_favorite,
            "newer write wins on A"
        );
        assert!(
            !b_store.list(100).unwrap()[0].is_favorite,
            "newer write wins on B"
        );
    }

    #[tokio::test]
    async fn recv_cursor_persists_to_store() {
        let gk = GroupKey::generate();
        let (a, a_store, _ka) = node(&gk).await;
        let (b, b_store, _kb) = node(&gk).await;

        b_store.insert(&text("from b"), None, false, "").unwrap();
        sync(&a, &b).await; // a pulls b's row → advances + persists cursor for b

        let key = format!("cursor:{}", b.endpoint_id());
        assert!(
            a_store.meta_get(&key).unwrap().is_some(),
            "watermark for the peer is persisted for restart resume"
        );
    }

    #[tokio::test]
    async fn sensitive_rows_are_not_synced() {
        let gk = GroupKey::generate();
        let (a, a_store, _ka) = node(&gk).await;
        let (b, b_store, _kb) = node(&gk).await;

        a_store
            .insert(&text("normal clip"), None, false, "")
            .unwrap();
        a_store
            .insert(&text("sk-supersecretvalue1234567890"), None, true, "key")
            .unwrap();
        sync(&a, &b).await;

        let on_b = b_store.list(100).unwrap();
        assert_eq!(on_b.len(), 1, "only the ordinary clip is synced");
        assert_eq!(on_b[0].preview_text, "normal clip");
        assert!(
            b_store.search("supersecret", 10).unwrap().is_empty(),
            "secret text must not reach the peer"
        );
        // The other direction too: B must not be able to push a secret to A.
        b_store
            .insert(&text("ghp_abcdefghijklmnopqrstuvwxyz0123456789"), None, true, "key")
            .unwrap();
        sync(&b, &a).await;
        assert!(
            a_store.search("ghp_", 10).unwrap().is_empty(),
            "secret pushed the other way is dropped"
        );
    }

    #[tokio::test]
    async fn wrong_group_key_rejects_rows() {
        let (a, a_store, _ka) = node(&GroupKey::generate()).await;
        let (b, b_store, _kb) = node(&GroupKey::generate()).await; // different key

        a_store.insert(&text("secret"), None, false, "").unwrap();
        sync(&a, &b).await; // AEAD open fails per row → nothing merges
        assert!(b_store.list(100).unwrap().is_empty());
    }

    /// After a revoke-rotation, the surviving peer adopts the new key over sync
    /// (no re-pair) and can read rows sealed under it.
    #[tokio::test]
    async fn rotated_key_distributes_to_survivor() {
        let gk = GroupKey::generate();
        let (a, a_store, a_keys) = node(&gk).await;
        let (b, b_store, b_keys) = node(&gk).await;

        // A and B know each other on the allowlist (recipient ↔ node id), as
        // pairing would have recorded.
        a_store
            .add_device(&b_keys.recipient(), "b", &b.endpoint_id())
            .unwrap();
        b_store
            .add_device(&a_keys.recipient(), "a", &a.endpoint_id())
            .unwrap();

        // A rotates (as a revoke would), then writes a row under the new key.
        a_keys.rotate().unwrap();
        assert_eq!(a_keys.epoch(), 1);
        let rec = a_store.insert(&text("after rotation"), None, false, "").unwrap();

        // One sync: A hands B the wrapped new key, then the row merges under it.
        sync(&a, &b).await;
        assert_eq!(b_keys.epoch(), 1, "survivor adopted the rotated key");
        let on_b = b_store.list(100).unwrap();
        assert_eq!(on_b.len(), 1);
        assert_eq!(on_b[0].id, rec.id);
    }
}
