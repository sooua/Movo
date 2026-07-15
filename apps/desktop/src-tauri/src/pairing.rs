//! Phase 5 — device pairing, allowlist, and sync-identity state for the Tauri
//! shell.
//!
//! Holds this device's durable age identity (group-key wrapping), durable iroh
//! secret (transport / node id), name, and — in `sync_meta` — the shared group
//! key + epoch. The group key lives behind an `Arc<Mutex<..>>` shared with the
//! running [`movo_sync::SyncNode`], so pairing (adopt) and revocation (rotate)
//! take effect on the live node immediately.
//!
//! Commands: show a pairing code (host), join with a code (guest), list the
//! allowlist, and revoke a device — revoking rotates the group key so the
//! removed device can no longer read data sealed afterwards.

use std::sync::{Arc, Mutex};

use anyhow::{anyhow, Result};
use base64::Engine;
use movo_crypto::{DeviceIdentity, GroupKey};
use movo_store::{DeviceRow, Store};
use movo_sync::{endpoint_id_of, join, HostGrant, JoinerHello, PairingHost, PeerInfo};
use serde::Serialize;
use tauri::{Emitter, State};

const KEY_IDENTITY: &str = "device_identity";
const KEY_IROH: &str = "iroh_secret";
const KEY_NAME: &str = "device_name";
const KEY_GROUP: &str = "group_key";
const KEY_EPOCH: &str = "epoch";

/// This device's pairing + sync identity, managed as Tauri state.
pub struct SyncState {
    store: Arc<Store>,
    identity: DeviceIdentity,
    name: String,
    /// Durable iroh secret key (32 bytes); the node binds it and peers dial its
    /// derived node id.
    iroh_sk: [u8; 32],
    endpoint_id: String,
    /// Live group key, shared with the running [`movo_sync::SyncNode`].
    group: Arc<Mutex<GroupKey>>,
}

impl SyncState {
    /// Load-or-create every durable identity + the founding group key. A fresh
    /// install becomes its own group of one; pairing joins another's group.
    pub fn init(store: Arc<Store>) -> Result<Self> {
        let identity = match store.meta_get(KEY_IDENTITY)? {
            Some(s) => DeviceIdentity::from_secret_string(&s)?,
            None => {
                let id = DeviceIdentity::generate();
                store.meta_set(KEY_IDENTITY, &id.to_secret_string())?;
                id
            }
        };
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
        let group = match store.meta_get(KEY_GROUP)? {
            Some(b64) => GroupKey::from_bytes(decode_sk(&b64)?),
            None => {
                let k = GroupKey::generate();
                save_group_key(&store, &k)?;
                store.meta_set(KEY_EPOCH, "0")?;
                k
            }
        };
        let endpoint_id = endpoint_id_of(&iroh_sk);
        Ok(SyncState {
            store,
            identity,
            name,
            iroh_sk,
            endpoint_id,
            group: Arc::new(Mutex::new(group)),
        })
    }

    /// The durable iroh secret, for [`movo_sync::SyncNode::spawn`].
    pub fn iroh_secret(&self) -> [u8; 32] {
        self.iroh_sk
    }

    /// The shared group-key handle to pass into the sync node.
    pub fn group_handle(&self) -> Arc<Mutex<GroupKey>> {
        self.group.clone()
    }

    pub fn store(&self) -> Arc<Store> {
        self.store.clone()
    }

    fn my_recipient(&self) -> String {
        self.identity.recipient().to_string()
    }

    /// Update the live group key + persist it. Shared with the node via the Arc.
    fn set_group(&self, key: GroupKey) -> Result<()> {
        *self.group.lock().expect("group key poisoned") = key.clone();
        save_group_key(&self.store, &key)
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
        recipient: state.my_recipient(),
        epoch: get_epoch(&state.store).map_err(|e| e.to_string())?,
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
    let grant = build_grant(&state).map_err(|e| e.to_string())?;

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
        recipient: state.my_recipient(),
        name: state.name.clone(),
        endpoint_id: state.endpoint_id.clone(),
    };
    let grant = join(&token, &code, hello)
        .await
        .map_err(|e| e.to_string())?;
    adopt_grant(&state, grant).map_err(|e| e.to_string())
}

/// Revoke a device: drop it from the allowlist and rotate the group key so it
/// can no longer decrypt anything sealed afterwards. Bumps the epoch.
///
/// ponytail: handing the rotated key to the *remaining* devices over live sync
/// is not done yet — after a revoke, survivors need a re-pair until that lands.
#[tauri::command]
pub fn remove_device(recipient: String, state: State<SyncState>) -> Result<(), String> {
    state
        .store
        .remove_device(&recipient)
        .map_err(|e| e.to_string())?;
    state
        .set_group(GroupKey::generate())
        .map_err(|e| e.to_string())?;
    let next = get_epoch(&state.store).map_err(|e| e.to_string())? + 1;
    state
        .store
        .meta_set(KEY_EPOCH, &next.to_string())
        .map_err(|e| e.to_string())
}

fn build_grant(state: &SyncState) -> Result<HostGrant> {
    let key = state.group.lock().expect("group key poisoned").clone();
    let mut roster = vec![PeerInfo {
        name: state.name.clone(),
        recipient: state.my_recipient(),
        endpoint_id: state.endpoint_id.clone(),
    }];
    for d in state.store.list_devices()? {
        roster.push(PeerInfo {
            name: d.name,
            recipient: d.recipient,
            endpoint_id: d.endpoint_id,
        });
    }
    Ok(HostGrant {
        group_key: *key.as_bytes(),
        epoch: get_epoch(&state.store)?,
        roster,
    })
}

fn adopt_grant(state: &SyncState, grant: HostGrant) -> Result<()> {
    state.set_group(GroupKey::from_bytes(grant.group_key))?;
    state.store.meta_set(KEY_EPOCH, &grant.epoch.to_string())?;
    let me = state.my_recipient();
    for p in grant.roster {
        if p.recipient != me {
            state.store.add_device(&p.recipient, &p.name, &p.endpoint_id)?;
        }
    }
    Ok(())
}

fn save_group_key(store: &Store, key: &GroupKey) -> Result<()> {
    store.meta_set(KEY_GROUP, &b64_encode(key.as_bytes()))
}

fn get_epoch(store: &Store) -> Result<u64> {
    Ok(store
        .meta_get(KEY_EPOCH)?
        .and_then(|s| s.parse().ok())
        .unwrap_or(0))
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
