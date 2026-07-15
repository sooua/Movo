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

pub mod pairing;
pub use pairing::{join, HostGrant, JoinerHello, PairingHost};

use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};

use anyhow::Result;
use iroh::{
    endpoint::{presets, Incoming, RelayMode},
    Endpoint, EndpointAddr, EndpointId, SecretKey,
};
use movo_crypto::GroupKey;
use movo_store::{Store, SyncRow};

/// ALPN handshake tag: pins this wire protocol version. Also doubles as the AEAD
/// associated data, binding every sealed row to this protocol label.
const ALPN: &[u8] = b"movo/sync/1";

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
    group_key: GroupKey,
    /// Per-peer watermark: the highest HLC we have merged *from* that peer. Used
    /// as the `changes_since` cursor for what we push *to* it — safe because all
    /// rows (local + merged) share one global HLC order.
    ///
    /// ponytail: single watermark, so we re-push our local backlog until the peer
    /// echoes something newer. Correct (merge is idempotent), just chatty; add a
    /// separate "last-sent" cursor in step 5 if LAN bandwidth ever matters.
    recv_cursor: Arc<Mutex<HashMap<EndpointId, String>>>,
}

impl SyncNode {
    /// Bind an iroh endpoint on `sk` and start the background accept loop.
    /// `store` and `group_key` are shared with every peer exchange.
    pub async fn spawn(sk: SecretKey, store: Arc<Store>, group_key: GroupKey) -> Result<Self> {
        // RelayMode::Disabled: LAN-only, no third-party relay (phase-5 decision).
        let endpoint = Endpoint::builder(presets::N0)
            .secret_key(sk)
            .alpns(vec![ALPN.to_vec()])
            .relay_mode(RelayMode::Disabled)
            .bind()
            .await?;
        let node = SyncNode {
            endpoint,
            store,
            group_key,
            recv_cursor: Arc::new(Mutex::new(HashMap::new())),
        };
        let bg = node.clone();
        tokio::spawn(async move {
            if let Err(e) = bg.serve().await {
                eprintln!("movo-sync: accept loop stopped: {e:#}");
            }
        });
        Ok(node)
    }

    /// This node's dialable address, exchanged out-of-band during pairing
    /// (step 4). Includes whatever direct/relay paths iroh has discovered.
    pub fn endpoint_addr(&self) -> EndpointAddr {
        self.endpoint.addr()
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

    /// Dial `peer` and run one full exchange (push local changes, pull theirs).
    pub async fn sync_with(&self, peer: EndpointAddr) -> Result<()> {
        let peer_id = peer.id;
        let conn = self.endpoint.connect(peer, ALPN).await?;
        let (mut send, mut recv) = conn.open_bi().await?;

        // Push: everything past our watermark for this peer. Snapshot the cursor
        // now — nothing has merged yet this round.
        let cursor = self.cursor_for(&peer_id);
        send.write_all(&self.encode_changes(cursor.as_deref())?)
            .await?;
        send.finish()?;

        // Pull: their reply, merged; advance our watermark to the newest we saw.
        let reply = recv.read_to_end(MAX_PAYLOAD).await?;
        let newest = self.merge_payload(&reply)?;
        self.advance_cursor(peer_id, newest);
        Ok(())
    }

    /// Listener side of one exchange.
    async fn handle(&self, incoming: Incoming) -> Result<()> {
        let conn = incoming.await?;
        let peer_id = conn.remote_id();
        let (mut send, mut recv) = conn.accept_bi().await?;

        let request = recv.read_to_end(MAX_PAYLOAD).await?;
        // Compute the reply from the watermark we held *before* merging their
        // push, so we don't bounce their own rows straight back at them.
        let cursor = self.cursor_for(&peer_id);
        let reply = self.encode_changes(cursor.as_deref())?;

        let newest = self.merge_payload(&request)?;
        self.advance_cursor(peer_id, newest);

        send.write_all(&reply).await?;
        send.finish()?;
        // Keep the stream alive until the peer has drained the reply.
        let _ = send.stopped().await;
        Ok(())
    }

    /// `bincode(Vec<sealed row>)` for every local row with `hlc > cursor`.
    fn encode_changes(&self, cursor: Option<&str>) -> Result<Vec<u8>> {
        let rows = self.store.changes_since(cursor)?;
        let sealed = rows
            .iter()
            .map(|row| {
                let raw = bincode::serialize(row)?;
                self.group_key.seal(&raw, ALPN)
            })
            .collect::<Result<Vec<Vec<u8>>>>()?;
        Ok(bincode::serialize(&sealed)?)
    }

    /// Decrypt + merge a payload; return the highest HLC of any row we accepted
    /// (for the peer watermark). A single unreadable row is skipped, not fatal.
    fn merge_payload(&self, buf: &[u8]) -> Result<Option<String>> {
        let sealed: Vec<Vec<u8>> = bincode::deserialize(buf)?;
        let mut newest: Option<String> = None;
        for item in sealed {
            let row = match self
                .group_key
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
            // row without letting its HLC advance our watermark.
            if self.store.merge(&row).is_err() {
                continue;
            }
            if newest.as_deref().is_none_or(|cur| hlc.as_str() > cur) {
                newest = Some(hlc);
            }
        }
        Ok(newest)
    }

    fn cursor_for(&self, peer: &EndpointId) -> Option<String> {
        self.recv_cursor
            .lock()
            .expect("recv_cursor poisoned")
            .get(peer)
            .cloned()
    }

    fn advance_cursor(&self, peer: EndpointId, newest: Option<String>) {
        let Some(newest) = newest else { return };
        let mut cursors = self.recv_cursor.lock().expect("recv_cursor poisoned");
        let slot = cursors.entry(peer).or_default();
        if newest > *slot {
            *slot = newest;
        }
    }
}

#[cfg(test)]
mod tests {
    use std::{
        net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
        time::Duration,
    };

    use movo_clipboard::ClipItem;

    use super::*;

    fn new_sk() -> SecretKey {
        let mut bytes = [0u8; 32];
        getrandom::getrandom(&mut bytes).unwrap();
        SecretKey::from_bytes(&bytes)
    }

    async fn node(gk: &GroupKey) -> (SyncNode, Arc<Store>) {
        let store = Arc::new(Store::open(":memory:").unwrap());
        let node = SyncNode::spawn(new_sk(), store.clone(), gk.clone())
            .await
            .unwrap();
        (node, store)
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
    async fn insert_favorite_and_tombstone_converge() {
        let gk = GroupKey::generate();
        let (a, a_store) = node(&gk).await;
        let (b, b_store) = node(&gk).await;

        // A inserts → dial B → row appears on B.
        let rec = a_store.insert(&text("hello from A"), None, false).unwrap();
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
        let (a, a_store) = node(&gk).await;
        let (b, b_store) = node(&gk).await;

        let rec = a_store.insert(&text("shared"), None, false).unwrap();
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
    async fn wrong_group_key_rejects_rows() {
        let (a, a_store) = node(&GroupKey::generate()).await;
        let (b, b_store) = node(&GroupKey::generate()).await; // different key

        a_store.insert(&text("secret"), None, false).unwrap();
        sync(&a, &b).await; // AEAD open fails per row → nothing merges
        assert!(b_store.list(100).unwrap().is_empty());
    }
}
