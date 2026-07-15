//! Shared group-key + epoch state (phase 5, step 6): the single source of truth
//! for "which key seals my clips right now", owned jointly by the app and the
//! running [`SyncNode`](crate::SyncNode).
//!
//! Rotation on device revocation bumps the epoch; the sync exchange distributes
//! the newer key to surviving peers (wrapped to each peer's age recipient), so a
//! revoke no longer forces the survivors to re-pair.

use std::sync::{Arc, Mutex};

use anyhow::{anyhow, Result};
use base64::Engine;
use movo_crypto::{
    unwrap_group_key, wrap_group_key, DeviceIdentity, DeviceRecipient, GroupKey,
};
use movo_store::Store;

const KEY_IDENTITY: &str = "device_identity";
const KEY_GROUP: &str = "group_key";
const KEY_EPOCH: &str = "epoch";

/// Durable key material for this device, persisted in `sync_meta`.
pub struct KeyState {
    identity: DeviceIdentity,
    group: Mutex<GroupKey>,
    epoch: Mutex<u64>,
    store: Arc<Store>,
}

impl KeyState {
    /// Load-or-create the device identity + founding group key (epoch 0). A fresh
    /// install becomes its own group of one.
    pub fn load(store: Arc<Store>) -> Result<Arc<Self>> {
        let identity = match store.meta_get(KEY_IDENTITY)? {
            Some(s) => DeviceIdentity::from_secret_string(&s)?,
            None => {
                let id = DeviceIdentity::generate();
                store.meta_set(KEY_IDENTITY, &id.to_secret_string())?;
                id
            }
        };
        let group = match store.meta_get(KEY_GROUP)? {
            Some(b64) => GroupKey::from_bytes(decode32(&b64)?),
            None => {
                let k = GroupKey::generate();
                store.meta_set(KEY_GROUP, &encode(k.as_bytes()))?;
                store.meta_set(KEY_EPOCH, "0")?;
                k
            }
        };
        let epoch = store
            .meta_get(KEY_EPOCH)?
            .and_then(|s| s.parse().ok())
            .unwrap_or(0);
        Ok(Arc::new(KeyState {
            identity,
            group: Mutex::new(group),
            epoch: Mutex::new(epoch),
            store,
        }))
    }

    pub fn current_key(&self) -> GroupKey {
        self.group.lock().expect("group poisoned").clone()
    }

    pub fn epoch(&self) -> u64 {
        *self.epoch.lock().expect("epoch poisoned")
    }

    /// This device's shareable age recipient (exchanged during pairing).
    pub fn recipient(&self) -> String {
        self.identity.recipient().to_string()
    }

    /// Rotate to a fresh key and bump the epoch (device revocation). Persisted.
    pub fn rotate(&self) -> Result<()> {
        let key = GroupKey::generate();
        let epoch = self.epoch() + 1;
        self.store_key(&key, epoch)
    }

    /// Force-set the key + epoch (joining another device's group during pairing).
    pub fn set(&self, key: GroupKey, epoch: u64) -> Result<()> {
        self.store_key(&key, epoch)
    }

    /// Adopt a key received over sync only if its epoch is newer than ours.
    /// Returns whether we took it.
    pub fn adopt(&self, key: GroupKey, epoch: u64) -> Result<bool> {
        if epoch <= self.epoch() {
            return Ok(false);
        }
        self.store_key(&key, epoch)?;
        Ok(true)
    }

    /// Wrap the current key to the allowlisted peer with this iroh node id, so
    /// only that device can unwrap it. `None` if the peer isn't on the allowlist.
    pub fn wrap_to_peer(&self, endpoint_id: &str) -> Result<Option<Vec<u8>>> {
        let Some(recipient) = self.store.device_recipient(endpoint_id)? else {
            return Ok(None);
        };
        if recipient.is_empty() {
            return Ok(None);
        }
        let recipient = DeviceRecipient::from_string(&recipient)?;
        Ok(Some(wrap_group_key(&self.current_key(), &[recipient])?))
    }

    /// Recover a wrapped group key addressed to this device.
    pub fn unwrap(&self, wrapped: &[u8]) -> Result<GroupKey> {
        unwrap_group_key(wrapped, &self.identity)
    }

    fn store_key(&self, key: &GroupKey, epoch: u64) -> Result<()> {
        *self.group.lock().expect("group poisoned") = key.clone();
        *self.epoch.lock().expect("epoch poisoned") = epoch;
        self.store.meta_set(KEY_GROUP, &encode(key.as_bytes()))?;
        self.store.meta_set(KEY_EPOCH, &epoch.to_string())?;
        Ok(())
    }
}

fn encode(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

fn decode32(b64: &str) -> Result<[u8; 32]> {
    base64::engine::general_purpose::STANDARD
        .decode(b64)?
        .as_slice()
        .try_into()
        .map_err(|_| anyhow!("stored group key has wrong length"))
}
