//! Phase 5 — device pairing, allowlist, and sync-identity state for the Tauri
//! shell.
//!
//! Holds this device's durable iroh secret (transport / node id) + name, and a
//! shared [`movo_sync::KeyState`] (durable age identity + group key + epoch,
//! persisted in `sync_meta`). The same `KeyState` is handed to the running
//! [`movo_sync::SyncNode`], so pairing (set) and revocation (rotate) take effect
//! on the live node immediately — and a rotated key is distributed to surviving
//! peers over the next sync.
//!
//! Commands: show a pairing code (host), join with a code (guest), list the
//! allowlist, and revoke a device — revoking rotates the group key so the
//! removed device can no longer read data sealed afterwards.

use std::sync::Arc;

use anyhow::{anyhow, Result};
use base64::Engine;
use movo_crypto::GroupKey;
use movo_store::{DeviceRow, Store};
use movo_sync::{endpoint_id_of, join, HostGrant, JoinerHello, KeyState, PairingHost, PeerInfo};
use serde::Serialize;
use tauri::{Emitter, State};

const KEY_IROH: &str = "iroh_secret";
const KEY_NAME: &str = "device_name";

/// This device's pairing + sync identity, managed as Tauri state.
pub struct SyncState {
    store: Arc<Store>,
    /// Durable age identity + group key + epoch, shared with the sync node.
    keys: Arc<KeyState>,
    name: String,
    /// Durable iroh secret key (32 bytes); the node binds it and peers dial its
    /// derived node id.
    iroh_sk: [u8; 32],
    endpoint_id: String,
}

impl SyncState {
    /// Load-or-create every durable identity + the founding group key. A fresh
    /// install becomes its own group of one; pairing joins another's group.
    pub fn init(store: Arc<Store>) -> Result<Self> {
        let keys = KeyState::load(store.clone())?;
        let iroh_sk = match store.meta_get(KEY_IROH)? {
            Some(s) => decode_sk(&s)?,
            None => {
                let sk = random_sk();
                store.meta_set(KEY_IROH, &b64_encode(&sk))?;
                sk
            }
        };
        let name = match store.meta_get(KEY_NAME)? {
            Some(n) => n,
            None => {
                let n = default_device_name();
                store.meta_set(KEY_NAME, &n)?;
                n
            }
        };
        let endpoint_id = endpoint_id_of(&iroh_sk);
        Ok(SyncState {
            store,
            keys,
            name,
            iroh_sk,
            endpoint_id,
        })
    }

    /// The durable iroh secret, for [`movo_sync::SyncNode::spawn_from_bytes`].
    pub fn iroh_secret(&self) -> [u8; 32] {
        self.iroh_sk
    }

    /// The shared key state to pass into the sync node.
    pub fn keys(&self) -> Arc<KeyState> {
        self.keys.clone()
    }

    pub fn store(&self) -> Arc<Store> {
        self.store.clone()
    }
}

/// What device A shows the user: a short SPAKE2 code (read aloud / typed) plus a
/// copy-paste token (A's dialable address, since there's no rendezvous yet).
#[derive(Serialize)]
pub struct PairingInfo {
    pub code: String,
    pub token: String,
}

/// This device's identity, for the settings header ("this device").
#[derive(Serialize)]
pub struct SyncInfo {
    pub name: String,
    pub recipient: String,
    pub epoch: u64,
}

#[tauri::command]
pub fn sync_info(state: State<SyncState>) -> Result<SyncInfo, String> {
    Ok(SyncInfo {
        name: state.name.clone(),
        recipient: state.keys.recipient(),
        epoch: state.keys.epoch(),
    })
}

#[tauri::command]
pub fn list_devices(state: State<SyncState>) -> Result<Vec<DeviceRow>, String> {
    state.store.list_devices().map_err(|e| e.to_string())
}

/// Host side: generate a code + token, then wait (in the background) for a
/// joiner. On success the joiner is added to the allowlist and a `device-paired`
/// event fires; a failure fires `pairing-failed`.
#[tauri::command]
pub async fn pairing_start(
    app: tauri::AppHandle,
    state: State<'_, SyncState>,
) -> Result<PairingInfo, String> {
    let code = gen_code();
    let host = PairingHost::start(code.clone())
        .await
        .map_err(|e| e.to_string())?;
    let token = host.token().map_err(|e| e.to_string())?;
    let grant = build_grant(&state);

    let store = state.store.clone();
    tauri::async_runtime::spawn(async move {
        match host.accept(grant).await {
            Ok(hello) => {
                if let Err(e) = store.add_device(&hello.recipient, &hello.name, &hello.endpoint_id) {
                    let _ = app.emit("pairing-failed", format!("save device failed: {e}"));
                } else {
                    let _ = app.emit("device-paired", hello.name);
                }
            }
            Err(e) => {
                let _ = app.emit("pairing-failed", e.to_string());
            }
        }
    });
    Ok(PairingInfo { code, token })
}

/// Guest side: dial the host's token with the code, adopt the granted group key
/// + epoch, and record every roster peer (including the host) on the allowlist.
#[tauri::command]
pub async fn pairing_join(
    token: String,
    code: String,
    state: State<'_, SyncState>,
) -> Result<(), String> {
    let hello = JoinerHello {
        recipient: state.keys.recipient(),
        name: state.name.clone(),
        endpoint_id: state.endpoint_id.clone(),
    };
    let grant = join(&token, &code, hello)
        .await
        .map_err(|e| e.to_string())?;
    adopt_grant(&state, grant).map_err(|e| e.to_string())
}

/// Revoke a device: drop it from the allowlist and rotate the group key so it
/// can no longer decrypt anything sealed afterwards. The rotated key reaches the
/// remaining devices on their next sync (KeyState epoch bump + distribution).
#[tauri::command]
pub fn remove_device(recipient: String, state: State<SyncState>) -> Result<(), String> {
    state
        .store
        .remove_device(&recipient)
        .map_err(|e| e.to_string())?;
    state.keys.rotate().map_err(|e| e.to_string())
}

fn build_grant(state: &SyncState) -> HostGrant {
    let mut roster = vec![PeerInfo {
        name: state.name.clone(),
        recipient: state.keys.recipient(),
        endpoint_id: state.endpoint_id.clone(),
    }];
    for d in state.store.list_devices().unwrap_or_default() {
        roster.push(PeerInfo {
            name: d.name,
            recipient: d.recipient,
            endpoint_id: d.endpoint_id,
        });
    }
    HostGrant {
        group_key: *state.keys.current_key().as_bytes(),
        epoch: state.keys.epoch(),
        roster,
    }
}

fn adopt_grant(state: &SyncState, grant: HostGrant) -> Result<()> {
    // Joining another device's group: force-take its key + epoch.
    state
        .keys
        .set(GroupKey::from_bytes(grant.group_key), grant.epoch)?;
    let me = state.keys.recipient();
    for p in grant.roster {
        if p.recipient != me {
            state.store.add_device(&p.recipient, &p.name, &p.endpoint_id)?;
        }
    }
    Ok(())
}

fn b64_encode(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

fn decode_sk(b64: &str) -> Result<[u8; 32]> {
    let bytes = base64::engine::general_purpose::STANDARD.decode(b64)?;
    bytes
        .as_slice()
        .try_into()
        .map_err(|_| anyhow!("stored 32-byte key has wrong length"))
}

fn random_sk() -> [u8; 32] {
    let mut b = [0u8; 32];
    getrandom::getrandom(&mut b).expect("OS RNG unavailable");
    b
}

/// A 6-digit numeric pairing code from the OS CSPRNG. SPAKE2 permits only one
/// online guess per pairing attempt and offline guessing is impossible, so this
/// entropy is ample.
fn gen_code() -> String {
    let mut b = [0u8; 4];
    getrandom::getrandom(&mut b).expect("OS RNG unavailable");
    format!("{:06}", u32::from_le_bytes(b) % 1_000_000)
}

/// Best-effort human label for this device (hostname), falling back to a
/// generic name. ponytail: env var, not a hostname crate — good enough for a UI
/// label the user can't yet rename.
fn default_device_name() -> String {
    std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .unwrap_or_else(|_| "this device".to_string())
}
