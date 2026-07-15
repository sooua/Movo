//! Device pairing (phase 5, step 4): a SPAKE2 short-code handshake that derives
//! a one-time key, used to safely hand the group key to a new device.
//!
//! Model (magic-wormhole): both sides run *symmetric* SPAKE2 with the same short
//! code. If the codes match they derive the same key; if they differ they each
//! derive a *different* key and detection happens at first use — the AEAD
//! [`PairKey::open`] fails (key confirmation). SPAKE2 is unaudited but exercised
//! **once per pairing** here, never on the sync hot path (design decision 4).
//!
//! Pure crypto — no network. The transport (over an iroh QUIC stream) lives in
//! `movo-sync`; this module just produces/consumes the handshake bytes.

use anyhow::{anyhow, Result};
use hkdf::Hkdf;
use sha2::Sha256;
use spake2::{Ed25519Group, Identity, Password, Spake2};

use crate::GroupKey;

/// Domain-separation label: the SPAKE2 identity, the HKDF info, and the AEAD
/// associated data all pin this pairing-protocol version.
const PAIR_LABEL: &[u8] = b"movo/pair/1";

/// One side of a SPAKE2 pairing handshake. Call [`start`](Self::start), send the
/// returned message to the peer, then [`finish`](Self::finish) with theirs.
pub struct Pairing {
    state: Spake2<Ed25519Group>,
}

impl Pairing {
    /// Begin a symmetric SPAKE2 session bound to `code`. Returns this side's
    /// outbound handshake message to send to the peer.
    pub fn start(code: &str) -> (Self, Vec<u8>) {
        let (state, msg) = Spake2::<Ed25519Group>::start_symmetric(
            &Password::new(code.as_bytes()),
            &Identity::new(PAIR_LABEL),
        );
        (Pairing { state }, msg)
    }

    /// Complete the handshake with the peer's message → the one-time
    /// [`PairKey`]. Errors only on a malformed peer message; a *wrong code* still
    /// succeeds here but yields a mismatched key (caught at first AEAD use).
    pub fn finish(self, peer_msg: &[u8]) -> Result<PairKey> {
        let secret = self
            .state
            .finish(peer_msg)
            .map_err(|e| anyhow!("SPAKE2 finish failed: {e:?}"))?;
        // HKDF-SHA256 to a fixed 32-byte key regardless of the raw secret length.
        let hk = Hkdf::<Sha256>::new(None, &secret);
        let mut key = [0u8; 32];
        hk.expand(PAIR_LABEL, &mut key)
            .map_err(|_| anyhow!("hkdf expand failed"))?;
        Ok(PairKey(GroupKey::from_bytes(key)))
    }
}

/// The one-time symmetric key both paired devices derive. Encrypts the group-key
/// transfer over the pairing channel. Reuses the audited XChaCha20-Poly1305
/// [`GroupKey`] AEAD — a mismatched code makes [`open`](Self::open) fail.
pub struct PairKey(GroupKey);

impl PairKey {
    /// Seal a pairing message (e.g. the group key + device roster).
    pub fn seal(&self, plaintext: &[u8]) -> Result<Vec<u8>> {
        self.0.seal(plaintext, PAIR_LABEL)
    }

    /// Open a sealed pairing message. Fails if the peer used a different code.
    pub fn open(&self, sealed: &[u8]) -> Result<Vec<u8>> {
        self.0.open(sealed, PAIR_LABEL)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Both sides with the same code derive the same transfer key.
    #[test]
    fn same_code_derives_shared_key() {
        let (a, msg_a) = Pairing::start("482913");
        let (b, msg_b) = Pairing::start("482913");
        let key_a = a.finish(&msg_b).unwrap();
        let key_b = b.finish(&msg_a).unwrap();

        let sealed = key_a.seal(b"group-key-bytes").unwrap();
        assert_eq!(key_b.open(&sealed).unwrap(), b"group-key-bytes");
    }

    /// A wrong code makes key confirmation fail: both `finish`, but the keys
    /// differ so the AEAD open is rejected.
    #[test]
    fn wrong_code_fails_key_confirmation() {
        let (a, msg_a) = Pairing::start("111111");
        let (b, msg_b) = Pairing::start("222222");
        let key_a = a.finish(&msg_b).unwrap();
        let key_b = b.finish(&msg_a).unwrap();

        let sealed = key_a.seal(b"secret").unwrap();
        assert!(
            key_b.open(&sealed).is_err(),
            "mismatched code must not decrypt"
        );
    }
}
