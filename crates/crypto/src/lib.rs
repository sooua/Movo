//! E2EE primitives for Movo phase 5 (multi-device sync). Three layers, all
//! standard audited constructions — never hand-rolled:
//!   (a) payload AEAD       — XChaCha20-Poly1305 over each clipboard item
//!   (b) device identity    — an age X25519 keypair per device
//!   (c) group-key envelope — age-encrypt the shared group key to N devices
//!
//! No network here: pure local crypto, fully unit-testable on any platform.

mod pairing;
pub use pairing::{PairKey, Pairing};

use std::io::{Read, Write};

use anyhow::{anyhow, Result};
use chacha20poly1305::{
    aead::{Aead, KeyInit, Payload},
    XChaCha20Poly1305, XNonce,
};

/// Bytes of the XChaCha20 nonce prepended to every sealed payload.
const NONCE_LEN: usize = 24;
/// Bytes of the symmetric group key.
const KEY_LEN: usize = 32;

/// The 32-byte symmetric "these are my devices" key. Encrypts clipboard
/// payloads (layer a); itself distributed to devices via [`wrap_group_key`]
/// (layer c). Rotate by generating a fresh one and re-wrapping to the remaining
/// devices (bump the epoch id in the caller).
#[derive(Clone)]
pub struct GroupKey([u8; KEY_LEN]);

impl GroupKey {
    /// Fresh random key from the OS CSPRNG.
    pub fn generate() -> Self {
        GroupKey(random_bytes())
    }

    pub fn from_bytes(bytes: [u8; KEY_LEN]) -> Self {
        GroupKey(bytes)
    }

    pub fn as_bytes(&self) -> &[u8; KEY_LEN] {
        &self.0
    }

    /// Seal `plaintext` under a fresh random nonce, authenticating (but not
    /// encrypting) `aad` — bind item metadata here (device id, hlc) so a
    /// ciphertext can't be replayed under different metadata. Output layout:
    /// `nonce (24 bytes) || ciphertext+tag`.
    pub fn seal(&self, plaintext: &[u8], aad: &[u8]) -> Result<Vec<u8>> {
        let cipher = XChaCha20Poly1305::new(self.0.as_ref().into());
        let nonce: [u8; NONCE_LEN] = random_bytes();
        let ct = cipher
            .encrypt(
                XNonce::from_slice(&nonce),
                Payload {
                    msg: plaintext,
                    aad,
                },
            )
            .map_err(|_| anyhow!("AEAD encrypt failed"))?;
        let mut out = Vec::with_capacity(NONCE_LEN + ct.len());
        out.extend_from_slice(&nonce);
        out.extend_from_slice(&ct);
        Ok(out)
    }

    /// Reverse of [`seal`]. Fails on a wrong key, mismatched `aad`, or any
    /// tampering (Poly1305 tag check).
    pub fn open(&self, sealed: &[u8], aad: &[u8]) -> Result<Vec<u8>> {
        if sealed.len() < NONCE_LEN {
            return Err(anyhow!("sealed payload too short"));
        }
        let (nonce, ct) = sealed.split_at(NONCE_LEN);
        let cipher = XChaCha20Poly1305::new(self.0.as_ref().into());
        cipher
            .decrypt(XNonce::from_slice(nonce), Payload { msg: ct, aad })
            .map_err(|_| anyhow!("AEAD decrypt failed (wrong key/aad or tampered)"))
    }
}

/// A device's long-term secret identity (X25519, via age). Persist with
/// [`to_secret_string`](Self::to_secret_string); share only its
/// [`recipient`](Self::recipient).
pub struct DeviceIdentity(age::x25519::Identity);

impl DeviceIdentity {
    /// Generate a new device keypair.
    pub fn generate() -> Self {
        DeviceIdentity(age::x25519::Identity::generate())
    }

    /// The shareable public half (exchanged during pairing).
    pub fn recipient(&self) -> DeviceRecipient {
        DeviceRecipient(self.0.to_public())
    }

    /// Secret encoding (`AGE-SECRET-KEY-1…`) for on-disk persistence. This is a
    /// secret — never log it.
    pub fn to_secret_string(&self) -> String {
        use age::secrecy::ExposeSecret;
        self.0.to_string().expose_secret().to_string()
    }

    pub fn from_secret_string(s: &str) -> Result<Self> {
        let id = s
            .parse::<age::x25519::Identity>()
            .map_err(|e| anyhow!("invalid device identity: {e}"))?;
        Ok(DeviceIdentity(id))
    }
}

/// A device's public recipient (`age1…`). Exchanged during pairing and stored
/// in the device allowlist.
#[derive(Clone)]
pub struct DeviceRecipient(age::x25519::Recipient);

impl DeviceRecipient {
    pub fn from_string(s: &str) -> Result<Self> {
        let r = s
            .parse::<age::x25519::Recipient>()
            .map_err(|e| anyhow!("invalid recipient: {e}"))?;
        Ok(DeviceRecipient(r))
    }
}

impl std::fmt::Display for DeviceRecipient {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.0)
    }
}

/// Encrypt the group key to every device recipient (age multi-recipient
/// envelope). Any listed device can [`unwrap_group_key`]; nobody else can. This
/// is the audited "encrypt to N X25519 public keys" construction — we compose
/// it, never re-implement the sealed box.
pub fn wrap_group_key(key: &GroupKey, recipients: &[DeviceRecipient]) -> Result<Vec<u8>> {
    if recipients.is_empty() {
        return Err(anyhow!("no recipients to wrap group key to"));
    }
    // Keep the cloned recipients alive while we hand age references to them.
    let recips: Vec<age::x25519::Recipient> = recipients.iter().map(|r| r.0.clone()).collect();
    let encryptor =
        age::Encryptor::with_recipients(recips.iter().map(|r| r as &dyn age::Recipient))
            .map_err(|e| anyhow!("age encryptor: {e}"))?;
    let mut out = Vec::new();
    let mut writer = encryptor.wrap_output(&mut out)?;
    writer.write_all(key.as_bytes())?;
    writer.finish()?;
    Ok(out)
}

/// Recover the group key from a [`wrap_group_key`] envelope using this device's
/// identity. Fails if this device was not a recipient.
pub fn unwrap_group_key(wrapped: &[u8], identity: &DeviceIdentity) -> Result<GroupKey> {
    let decryptor = age::Decryptor::new(wrapped)?;
    let mut reader = decryptor.decrypt(std::iter::once(&identity.0 as &dyn age::Identity))?;
    let mut bytes = Vec::new();
    reader.read_to_end(&mut bytes)?;
    let arr: [u8; KEY_LEN] = bytes
        .as_slice()
        .try_into()
        .map_err(|_| anyhow!("unwrapped group key has wrong length"))?;
    Ok(GroupKey::from_bytes(arr))
}

/// Hash an app-lock PIN into a PHC verifier string (Argon2id, random salt) for
/// on-disk storage. The PIN gates the UI only — the local DB is plaintext — so
/// this protects the *stored hash* from casual inspection, not data at rest.
pub fn hash_pin(pin: &str) -> Result<String> {
    use argon2::password_hash::{rand_core::OsRng, PasswordHasher, SaltString};
    use argon2::Argon2;
    let salt = SaltString::generate(&mut OsRng);
    Argon2::default()
        .hash_password(pin.as_bytes(), &salt)
        .map(|h| h.to_string())
        .map_err(|e| anyhow!("argon2 hash: {e}"))
}

/// Verify a PIN against a [`hash_pin`] verifier string. Returns `false` on any
/// mismatch or malformed hash — never errors on a wrong PIN.
pub fn verify_pin(pin: &str, hash: &str) -> bool {
    use argon2::password_hash::{PasswordHash, PasswordVerifier};
    use argon2::Argon2;
    match PasswordHash::new(hash) {
        Ok(parsed) => Argon2::default()
            .verify_password(pin.as_bytes(), &parsed)
            .is_ok(),
        Err(_) => false,
    }
}

/// Header of a password-sealed file: magic, then the format version.
const PASSWORD_MAGIC: &[u8; 8] = b"MOVOPW01";
const SALT_LEN: usize = 16;

/// Derive a 32-byte key from a password with Argon2id (default parameters).
fn password_key(password: &str, salt: &[u8]) -> Result<GroupKey> {
    let mut key = [0u8; KEY_LEN];
    argon2::Argon2::default()
        .hash_password_into(password.as_bytes(), salt, &mut key)
        .map_err(|e| anyhow!("argon2 derive: {e}"))?;
    Ok(GroupKey(key))
}

/// Encrypt `plaintext` with a key derived from `password` (Argon2id, random
/// salt) under XChaCha20-Poly1305. Layout: `magic || salt || nonce || ct+tag`;
/// the header is authenticated, so a changed salt or version fails to open.
pub fn seal_with_password(password: &str, plaintext: &[u8]) -> Result<Vec<u8>> {
    let salt: [u8; SALT_LEN] = random_bytes();
    let mut header = Vec::with_capacity(PASSWORD_MAGIC.len() + SALT_LEN);
    header.extend_from_slice(PASSWORD_MAGIC);
    header.extend_from_slice(&salt);
    let sealed = password_key(password, &salt)?.seal(plaintext, &header)?;
    header.extend_from_slice(&sealed);
    Ok(header)
}

/// Reverse of [`seal_with_password`]. Fails on a wrong password, a file that is
/// not in this format, or any tampering.
pub fn open_with_password(password: &str, data: &[u8]) -> Result<Vec<u8>> {
    let head = PASSWORD_MAGIC.len() + SALT_LEN;
    if data.len() < head || &data[..PASSWORD_MAGIC.len()] != PASSWORD_MAGIC {
        return Err(anyhow!("not a Movo encrypted file"));
    }
    let (header, sealed) = data.split_at(head);
    password_key(password, &header[PASSWORD_MAGIC.len()..])?
        .open(sealed, header)
        .map_err(|_| anyhow!("wrong password or damaged file"))
}

/// Fill an array of any length from the OS CSPRNG.
fn random_bytes<const N: usize>() -> [u8; N] {
    let mut buf = [0u8; N];
    getrandom::getrandom(&mut buf).expect("OS RNG unavailable");
    buf
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn password_seal_roundtrip_and_rejects() {
        let sealed = seal_with_password("correct horse", b"backup bytes").unwrap();
        assert_eq!(open_with_password("correct horse", &sealed).unwrap(), b"backup bytes");
        assert!(open_with_password("wrong", &sealed).is_err());
        let mut tampered = sealed.clone();
        tampered[10] ^= 1; // salt byte
        assert!(open_with_password("correct horse", &tampered).is_err());
        assert!(open_with_password("correct horse", b"plain file").is_err());
        // Fresh salt and nonce every time.
        assert_ne!(sealed, seal_with_password("correct horse", b"backup bytes").unwrap());
    }

    #[test]
    fn seal_open_roundtrip() {
        let k = GroupKey::generate();
        let sealed = k.seal(b"hello clipboard", b"aad-meta").unwrap();
        assert_ne!(&sealed[NONCE_LEN..], b"hello clipboard"); // actually encrypted
        let out = k.open(&sealed, b"aad-meta").unwrap();
        assert_eq!(out, b"hello clipboard");
    }

    #[test]
    fn open_rejects_wrong_aad() {
        let k = GroupKey::generate();
        let sealed = k.seal(b"secret", b"device-A").unwrap();
        assert!(k.open(&sealed, b"device-B").is_err());
    }

    #[test]
    fn open_rejects_wrong_key_and_tamper() {
        let k = GroupKey::generate();
        let other = GroupKey::generate();
        let mut sealed = k.seal(b"secret", b"").unwrap();
        assert!(other.open(&sealed, b"").is_err());
        // Flip a ciphertext byte → tag check fails.
        let last = sealed.len() - 1;
        sealed[last] ^= 0x01;
        assert!(k.open(&sealed, b"").is_err());
    }

    #[test]
    fn identity_secret_string_roundtrip() {
        let id = DeviceIdentity::generate();
        let s = id.to_secret_string();
        let back = DeviceIdentity::from_secret_string(&s).unwrap();
        // Same secret ⇒ same public recipient.
        assert_eq!(id.recipient().to_string(), back.recipient().to_string());
    }

    #[test]
    fn wrap_reaches_every_device_but_no_outsider() {
        let dev_a = DeviceIdentity::generate();
        let dev_b = DeviceIdentity::generate();
        let outsider = DeviceIdentity::generate();

        let key = GroupKey::generate();
        let wrapped = wrap_group_key(&key, &[dev_a.recipient(), dev_b.recipient()]).unwrap();

        // Both listed devices recover the exact key bytes.
        assert_eq!(
            unwrap_group_key(&wrapped, &dev_a).unwrap().as_bytes(),
            key.as_bytes()
        );
        assert_eq!(
            unwrap_group_key(&wrapped, &dev_b).unwrap().as_bytes(),
            key.as_bytes()
        );
        // A non-recipient cannot.
        assert!(unwrap_group_key(&wrapped, &outsider).is_err());
    }

    #[test]
    fn rotation_excludes_removed_device() {
        let dev_a = DeviceIdentity::generate();
        let dev_b = DeviceIdentity::generate();

        // Rotate: new key wrapped only to the surviving device (A).
        let new_key = GroupKey::generate();
        let wrapped = wrap_group_key(&new_key, &[dev_a.recipient()]).unwrap();
        assert_eq!(
            unwrap_group_key(&wrapped, &dev_a).unwrap().as_bytes(),
            new_key.as_bytes()
        );
        // Removed device B can no longer open the rotated key.
        assert!(unwrap_group_key(&wrapped, &dev_b).is_err());
    }

    #[test]
    fn wrap_requires_recipients() {
        assert!(wrap_group_key(&GroupKey::generate(), &[]).is_err());
    }

    #[test]
    fn pin_hash_verifies_and_rejects() {
        let h = hash_pin("1234").unwrap();
        assert!(verify_pin("1234", &h));
        assert!(!verify_pin("0000", &h));
        // Distinct salts → distinct hashes for the same PIN.
        assert_ne!(h, hash_pin("1234").unwrap());
        // Malformed stored hash never panics, just fails.
        assert!(!verify_pin("1234", "not-a-phc-string"));
    }
}
