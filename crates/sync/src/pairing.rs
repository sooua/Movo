//! Pairing transport (phase 5, step 4): runs the [`movo_crypto`] SPAKE2
//! handshake over a one-shot iroh QUIC stream, then hands the group key to a new
//! device under the derived one-time key.
//!
//! No rendezvous server and no mDNS yet (step 5), so the host advertises a
//! **pairing token** — its serialized iroh address — which the joiner pastes,
//! alongside the short SPAKE2 code the user reads out. The token gets the joiner
//! to the host; the code authorizes and encrypts the transfer.
//!
//! Flow (joiner dials host):
//!   1. joiner → host: SPAKE2 message; host → joiner: SPAKE2 message → both
//!      derive the one-time [`PairKey`];
//!   2. joiner → host: sealed [`JoinerHello`] (its age recipient + name);
//!   3. host → joiner: sealed [`HostGrant`] (group key, epoch, device roster).
//! The host adds the joiner to its allowlist; the joiner adopts the group key.

use anyhow::{anyhow, Result};
use base64::Engine;
use iroh::{
    endpoint::{presets, RelayMode},
    Endpoint, EndpointAddr, SecretKey,
};
use movo_crypto::{GroupKey, Pairing};
use serde::{Deserialize, Serialize};

/// ALPN for the pairing handshake — distinct from the sync protocol so a pairing
/// dial never lands on the sync accept loop.
const PAIR_ALPN: &[u8] = b"movo/pair/1";

/// Cap on any single handshake frame — SPAKE2 messages are ~33 B, sealed
/// payloads are small (a 32-byte key + a short roster). 1 MiB is head-room.
const MAX_FRAME: usize = 1024 * 1024;

/// One device on the roster: its age recipient (group key wraps to it), durable
/// iroh node id (dialed for sync), and a UI label.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PeerInfo {
    pub name: String,
    pub recipient: String,
    pub endpoint_id: String,
}

/// What the joiner presents to the host: its durable age public key (the group
/// key is wrapped to this), its iroh node id, and a human label.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JoinerHello {
    pub recipient: String,
    pub name: String,
    pub endpoint_id: String,
}

/// What the host grants the joiner: the shared group key, its epoch, and the
/// current device roster (incl. the host) so the joiner's allowlist matches.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HostGrant {
    pub group_key: [u8; 32],
    pub epoch: u64,
    pub roster: Vec<PeerInfo>,
}

/// Host side (device A). Binds a short-lived pairing endpoint; [`token`] is
/// shown to the user, [`accept`] awaits one joiner and completes the handshake.
pub struct PairingHost {
    endpoint: Endpoint,
    code: String,
}

impl PairingHost {
    /// Bind a pairing endpoint with a fresh ephemeral iroh key and the given
    /// short code. LAN-only (relay disabled), matching the sync node.
    pub async fn start(code: String) -> Result<Self> {
        let endpoint = Endpoint::builder(presets::N0)
            .secret_key(random_sk())
            .alpns(vec![PAIR_ALPN.to_vec()])
            .relay_mode(RelayMode::Disabled)
            .bind()
            .await?;
        Ok(PairingHost { endpoint, code })
    }

    /// The copy-paste pairing token (this host's dialable iroh address).
    pub fn token(&self) -> Result<String> {
        encode_token(&self.endpoint.addr())
    }

    /// Await one joiner and run the handshake. `grant` is what to hand over
    /// (group key + roster); returns the joiner's [`JoinerHello`] so the caller
    /// can add it to the allowlist. One-shot: bind a fresh host per pairing.
    pub async fn accept(&self, grant: HostGrant) -> Result<JoinerHello> {
        let incoming = self
            .endpoint
            .accept()
            .await
            .ok_or_else(|| anyhow!("pairing endpoint closed before a joiner arrived"))?;
        let conn = incoming.await?;
        self.handshake(&conn, grant).await
    }

    async fn handshake(
        &self,
        conn: &iroh::endpoint::Connection,
        grant: HostGrant,
    ) -> Result<JoinerHello> {
        let (mut send, mut recv) = conn.accept_bi().await?;

        // SPAKE2: read the joiner's message, send ours, derive the key.
        let (pairing, my_msg) = Pairing::start(&self.code);
        let their_msg = read_frame(&mut recv).await?;
        write_frame(&mut send, &my_msg).await?;
        let key = pairing.finish(&their_msg)?;

        // Joiner identifies itself. A wrong code means its hello won't open — we
        // then reply with a frame the joiner likewise can't open, so its read
        // returns and it reports failure rather than hanging on the grant.
        let hello = match key.open(&read_frame(&mut recv).await?) {
            Ok(pt) => bincode::deserialize::<JoinerHello>(&pt)?,
            Err(e) => {
                let _ = write_frame(&mut send, b"reject").await;
                let _ = send.finish();
                // Wait for the joiner to drain the reject before dropping the
                // connection, so its read returns instead of hanging.
                let _ = send.stopped().await;
                return Err(e);
            }
        };

        write_frame(&mut send, &key.seal(&bincode::serialize(&grant)?)?).await?;
        send.finish()?;
        let _ = send.stopped().await;
        Ok(hello)
    }
}

/// Joiner side (device B). Dials the host's `token`, runs the handshake with
/// `code`, presents `hello`, and returns the granted group key + roster.
pub async fn join(token: &str, code: &str, hello: JoinerHello) -> Result<HostGrant> {
    let addr = decode_token(token)?;
    let endpoint = Endpoint::builder(presets::N0)
        .secret_key(random_sk())
        .alpns(vec![PAIR_ALPN.to_vec()])
        .relay_mode(RelayMode::Disabled)
        .bind()
        .await?;
    let conn = endpoint.connect(addr, PAIR_ALPN).await?;
    let (mut send, mut recv) = conn.open_bi().await?;

    // SPAKE2: dialer sends first.
    let (pairing, my_msg) = Pairing::start(code);
    write_frame(&mut send, &my_msg).await?;
    let their_msg = read_frame(&mut recv).await?;
    let key = pairing.finish(&their_msg)?;

    // Identify, then receive the grant. A wrong code makes `open` fail here (the
    // host replied with an unopenable rejection frame) → pairing aborts.
    write_frame(&mut send, &key.seal(&bincode::serialize(&hello)?)?).await?;
    let grant: HostGrant = bincode::deserialize(&key.open(&read_frame(&mut recv).await?)?)?;
    send.finish()?;
    Ok(grant)
}

/// A convenience for callers holding a raw [`GroupKey`]: its 32 bytes for a
/// [`HostGrant`].
pub fn grant_key_bytes(key: &GroupKey) -> [u8; 32] {
    *key.as_bytes()
}

fn encode_token(addr: &EndpointAddr) -> Result<String> {
    Ok(base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bincode::serialize(addr)?))
}

fn decode_token(token: &str) -> Result<EndpointAddr> {
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(token.trim())
        .map_err(|_| anyhow!("malformed pairing token"))?;
    Ok(bincode::deserialize(&bytes)?)
}

fn random_sk() -> SecretKey {
    let mut bytes = [0u8; 32];
    getrandom::getrandom(&mut bytes).expect("OS RNG unavailable");
    SecretKey::from_bytes(&bytes)
}

/// Length-prefixed (u32 BE) frame write over a QUIC stream.
async fn write_frame(send: &mut iroh::endpoint::SendStream, data: &[u8]) -> Result<()> {
    send.write_all(&(data.len() as u32).to_be_bytes()).await?;
    send.write_all(data).await?;
    Ok(())
}

async fn read_frame(recv: &mut iroh::endpoint::RecvStream) -> Result<Vec<u8>> {
    let mut len = [0u8; 4];
    recv.read_exact(&mut len).await?;
    let len = u32::from_be_bytes(len) as usize;
    if len > MAX_FRAME {
        return Err(anyhow!("pairing frame too large: {len}"));
    }
    let mut buf = vec![0u8; len];
    recv.read_exact(&mut buf).await?;
    Ok(buf)
}

#[cfg(test)]
mod tests {
    use std::{
        net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
        time::Duration,
    };

    use movo_crypto::DeviceIdentity;

    use super::*;

    /// Loopback token for the host — avoids mDNS/real-LAN discovery in tests,
    /// mirroring the sync integration tests.
    fn loopback_token(host: &PairingHost) -> String {
        let bound = host
            .endpoint
            .bound_sockets()
            .into_iter()
            .next()
            .expect("bound socket");
        let ip = if bound.is_ipv4() {
            IpAddr::V4(Ipv4Addr::LOCALHOST)
        } else {
            IpAddr::V6(Ipv6Addr::LOCALHOST)
        };
        let addr = EndpointAddr::new(host.endpoint.id())
            .with_ip_addr(SocketAddr::new(ip, bound.port()));
        encode_token(&addr).unwrap()
    }

    #[tokio::test]
    async fn pairing_transfers_group_key_and_identifies_joiner() {
        let group = GroupKey::generate();
        let host_dev = DeviceIdentity::generate();
        let join_dev = DeviceIdentity::generate();

        let host = PairingHost::start("824461".into()).await.unwrap();
        let token = loopback_token(&host);

        let grant = HostGrant {
            group_key: grant_key_bytes(&group),
            epoch: 1,
            roster: vec![PeerInfo {
                name: "host".into(),
                recipient: host_dev.recipient().to_string(),
                endpoint_id: "host-node-id".into(),
            }],
        };
        let hello = JoinerHello {
            recipient: join_dev.recipient().to_string(),
            name: "phone".into(),
            endpoint_id: "joiner-node-id".into(),
        };

        // Run both sides concurrently.
        let host_task = tokio::spawn(async move { host.accept(grant).await });
        let got_grant = tokio::time::timeout(Duration::from_secs(10), join(&token, "824461", hello))
            .await
            .expect("join timed out")
            .expect("join failed");
        let got_hello = host_task.await.unwrap().expect("accept failed");

        // Joiner received the exact group key + roster.
        assert_eq!(got_grant.group_key, *group.as_bytes());
        assert_eq!(got_grant.epoch, 1);
        assert_eq!(got_grant.roster.len(), 1);
        // Host learned the joiner's identity + node id.
        assert_eq!(got_hello.name, "phone");
        assert_eq!(got_hello.recipient, join_dev.recipient().to_string());
        assert_eq!(got_hello.endpoint_id, "joiner-node-id");
    }

    #[tokio::test]
    async fn wrong_code_aborts_pairing() {
        let group = GroupKey::generate();
        let join_dev = DeviceIdentity::generate();

        let host = PairingHost::start("111111".into()).await.unwrap();
        let token = loopback_token(&host);

        let grant = HostGrant {
            group_key: grant_key_bytes(&group),
            epoch: 1,
            roster: vec![],
        };
        let hello = JoinerHello {
            recipient: join_dev.recipient().to_string(),
            name: "phone".into(),
            endpoint_id: "joiner-node-id".into(),
        };

        // Host opens the joiner's hello with a key derived from the wrong code →
        // AEAD open fails → accept errors.
        let host_task = tokio::spawn(async move { host.accept(grant).await });
        let join_res =
            tokio::time::timeout(Duration::from_secs(10), join(&token, "999999", hello)).await;

        assert!(host_task.await.unwrap().is_err(), "host must reject bad code");
        // The joiner either errors on the sealed grant or on the closed stream.
        assert!(join_res.expect("join timed out").is_err());
    }
}
