# Phase 5 — Cloud Sync + E2EE: Technical Research & Architecture Design

> Status: **design / research** (no code written). Prerequisite gate (local phases 1–4
> stable, Windows-verified) is met. Facts below verified against crates.io / GitHub /
> audit sources on **2026-07-15** — not from memory.

## Goal

Sync one user's clipboard history across **their own 2–5 devices** (macOS + Windows,
mobile later), such that:

- **no third party in the default path** (owner chose LAN-only); and if a relay is ever
  added it stays **zero-knowledge** — content is E2E-encrypted client-side, so any relay
  only ever holds ciphertext;
- devices converge without a collaborative-editing engine (this is not multi-user
  co-editing — it's one person's devices);
- the design stays true to the lean 3-crate architecture and the open-source-first /
  never-self-design-crypto constraints.

This is **not** collaborative editing. That single fact shrinks every decision below.

---

## Decision 1 — Sync data model & conflict resolution

**Chosen: Last-Write-Wins + Hybrid Logical Clocks (HLC). No CRDT.**

| Candidate | License | Maintenance (2026-07) | Fit |
|---|---|---|---|
| **cr-sqlite** (Vlcn) | Apache-2.0 | **Dormant** — last release 2025-01-17, author moved on | Only SQLite-native CRDT, but building on an abandoned 0.x C extension = 3am page. Reject as base. |
| **Automerge** | MIT | Active (Automerge 3) | Document CRDT, not SQL. Impedance mismatch + op-history bloat on a churning clipboard. Wrong shape. |
| **Yrs / Y-CRDT** | MIT | **Healthiest** — 0.27.3 (2026-07-13) | Best-maintained CRDT, but built for concurrent shared types we don't have. Same history-growth downside. |
| **LWW + HLC** | own code (~40 lines) + optional `uhlc` | Stable 2014 algorithm, nothing to rot | **Native fit.** |

**Why LWW+HLC.** New clips are immutable, UUID-keyed, append-only rows → structurally
conflict-free. The only mutations are `is_favorite` and `is_deleted` (a tombstone),
where "latest write wins" is exactly what one user wants across their own devices. HLC
gives causal, monotonic, drift-tolerant ordering to decide "latest" without trusting
wall-clock skew between machines. Adds one `hlc` column + a sync-cursor table; no heavy
dependency; cleanest E2EE story (a sync row is just `{id, hlc, ciphertext}`); won't rot.

CRDTs earn their weight only when independent edits **to the same field** must merge
without losing intent. This workload has none of that.

**Design-forward hedge:** wrap the sync payload in a **versioned envelope** so a future
migration to a real CRDT (yrs, if ever forced) stays possible. We almost certainly never
will.

---

## Decision 2 — Transport / backend topology

**Chosen (owner decision): LAN-only device-to-device via iroh (mDNS local discovery +
direct QUIC). Zero third party. Store-and-forward relay DEFERRED.**

The owner picked the **most-private** posture: no third-party server in the default path.
Accepted tradeoff — **devices sync only when both are online on the same/reachable
network**; the cross-network / offline-device case (laptop asleep) is explicitly **out of
scope for v1** and is what a future relay would add.

| Candidate | License | Maintenance (2026-07) | Fit for LAN-only |
|---|---|---|---|
| **iroh** (n0) | Apache-2.0/MIT | **v1.0.1 (2026-06-29)**, very active | **Chosen.** Native Rust/Tauri fit; QUIC transport E2E-encrypted, dial-by-public-key; local (mDNS) discovery built in; WAN hole-punch + relay fallback available *later* with no rewrite. |
| **rust-libp2p** | MIT/Apache-2.0 | 0.56 (~1yr) | iroh minus polish, bigger footprint. Skip. |
| **Thin relay + object storage** (R2/B2 or MinIO/garage) | client libs MIT/Apache-2.0; server AGPL-3.0 | commodity | **Deferred** — the cross-network/offline answer. Ciphertext blobs = zero-knowledge by construction. Add when offline-device sync is wanted. |
| **Matrix** (matrix-rust-sdk) | Apache-2.0 | active | Homeserver burden + metadata leakage. Poor. |
| **Managed sync-as-a-service** | mostly OSS | active | Syncs **plaintext** server-side → not zero-knowledge. Disqualified. |

**Why iroh for LAN-only.** iroh gives, in one native-Rust crate: local peer discovery
(mDNS), an authenticated encrypted QUIC channel keyed by each device's public key, and —
crucially — a clean upgrade path to WAN (hole-punching) and store-and-forward (`iroh-docs`
/ a relay) **without changing the app model**. The device's **iroh node identity
(ed25519) doubles as its long-term device key** from Decision 4, consolidating identity.

**Layering note.** iroh already encrypts transport, but we still keep the app-layer
payload E2EE (Decision 3): it protects data **at rest** and keeps any *future* relay/store
zero-knowledge. Transport auth (iroh) and content encryption (our AEAD) are separate
layers on purpose.

**Deferred:** WAN hole-punch + zero-knowledge store-and-forward relay (object storage),
for the offline-device / cross-network case.

---

## Decision 3 — E2EE cryptography (never self-design)

**Chosen, layered — all audited standard constructions, all pure-Rust (clean mac+win
cross-compile, no C toolchain):**

| Layer | Job | Library | Construction |
|---|---|---|---|
| **(a) Payload** | encrypt each clipboard item before it leaves the device | RustCrypto `chacha20poly1305` | **XChaCha20-Poly1305**, random 24-byte nonce per item (no counter bookkeeping), metadata (device id, hlc) as associated data |
| **(b) Key distribution** | wrap the group key to each device's public key | `age` crate (X25519 recipients) | age *is* the audited, standard "encrypt to N X25519 recipients" envelope — never hand-roll ECIES |
| **(c) Group key** | the "these are my devices" 32-byte symmetric key | own ~50 lines over (b) | add device → age-wrap existing key to new recipient; remove device → fresh key, re-wrap to remaining, bump epoch id (coarse forward secrecy at rotation) |
| pairing-code stretch | derive/authenticate pairing | RustCrypto `argon2` + `hkdf` | see Decision 4 |

| Library | Latest (verified) | License | Audit / pedigree |
|---|---|---|---|
| RustCrypto `chacha20poly1305` | 0.10.x | Apache-2.0/MIT | NCC Group audit 2020, no significant findings |
| `age` / `rage` | age 0.11.3 | MIT/Apache-2.0 | age format widely reviewed; X25519 + ChaCha20-Poly1305 |
| `x25519-dalek` | 2.0.1 | BSD-3-Clause | de-facto standard X25519 |
| `argon2`, `hkdf` | 0.5.x | Apache-2.0/MIT | standard KDFs |
| `dryoc` (alt to age box) | 0.7.0 | MIT | libsodium-compatible, pure-Rust |
| **OpenMLS** (RFC 9420) | 0.8.x | MIT | **SRLabs audit 2025, no major issues** — but **deferred** |
| ~~`sodiumoxide`~~ | — | — | **Rejected**: deprecated + C bindings hurt cross-compile |

**Is MLS overkill? Yes.** RFC 9420 solves large, dynamic groups of **mutually
distrusting** members needing forward secrecy + post-compromise security with log(n)
rekey. Our group is 2–5 devices owned by one person — the adversarial-member machinery
goes unused and log(n) is irrelevant at n=5. The honest trade MLS buys is FS/PCS; a
shared-key design lacks those (a leaked group key exposes items until rotation). For a
personal clipboard, rotate-on-device-removal + periodic rotation is proportionate. Adopt
OpenMLS later **only if** the threat model demands FS/PCS across many devices — it's
audited and ready, just not the *first* tool.

**Transport crypto:** none needed beyond TLS to the relay (relay never sees plaintext).
`snow`/Noise only if we build the direct-P2P fast-path.

---

## Decision 4 — Device pairing & key management

**Chosen: SPAKE2 short-code bootstrap (magic-wormhole model) → durable Syncthing-style
X25519 device identities.**

| Approach | Crate | License | Audited PAKE? | Offline-dict-attack | Desktop UX |
|---|---|---|---|---|---|
| **SPAKE2** (symmetric PAKE) | `spake2` 0.4.0 | MIT/Apache-2.0 | real PAKE, crate unaudited | **immune** (code never on wire) | type one short code — **best** |
| Noise XX + fingerprint (SAS) | `snow` 0.10.0 | MIT/Apache-2.0 | framework, human SAS check | N/A (static keys) | compare fingerprint — error-prone |
| Passphrase → Argon2id | `argon2` | MIT/Apache-2.0 | KDF, **not** a PAKE | vulnerable unless high-entropy | fallback only |
| OPAQUE (aPAKE) | `opaque-ke` 4.0.1 | MIT/Apache-2.0 | **NCC audit 2021** | resistant | models user↔server login — **wrong shape** |
| QR direct transfer | any | — | transport, not protocol | resistant | desktop webcams face wrong way — **defer to mobile** |

**Prior art:** imitate **magic-wormhole** (SPAKE2 short code) for bootstrap; imitate
**Syncthing** (per-device long-term keypair + device-ID allowlist) for durable trust;
**do not** imitate Tailscale (trusts a coordination server with the identity graph).

**Pairing flow:**

1. Device A ("add a device") generates a one-time wormhole-style code
   (`7-hunter-velvet`) and starts a SPAKE2 session with it as the shared secret.
2. Rendezvous: A publishes its SPAKE2 message to the relay keyed by the nameplate — or
   **mDNS on the LAN** for a serverless path. Relay only forwards opaque PAKE bytes.
3. Device B shows a code-entry field; user types A's code; B runs the matching SPAKE2
   side.
4. Both derive the same 32-byte session key. Relay saw only PAKE messages → **cannot**
   derive it. Wrong code = attacker's single detectable online guess, pairing aborts.
5. Over this authenticated channel each device sends its **long-term X25519 static
   public key** + device name; both persist the peer's pubkey to a device allowlist.
6. The group content key is age-wrapped to each device's static pubkey. Future reconnects
   use the persisted keys — **no code re-entry**; revocation = drop a pubkey + rotate.
7. Discard the one-time code and SPAKE2 session key.

**Caveat:** the `spake2` crate is unaudited and last stable-released 2023 (still
maintained). Mitigate by pinning it, watching RustCrypto advisories, and exercising it
**once per pairing** (SPAKE2 bootstraps durable X25519 keys) rather than on every sync.

---

## Resulting architecture (fits the lean 3-crate model)

Two new crates, per the original "sync/crypto 到对应阶段再加" note:

```
crates/
  clipboard/   (existing)
  store/       (existing) — add: hlc column, sync-cursor table, versioned envelope
  crypto/      (NEW) — payload AEAD (a), age key-wrap (b), group key + rotation (c), SPAKE2 pairing (4)
  sync/        (NEW) — HLC merge (1), iroh LAN transport (2), device allowlist
apps/
  desktop/     (existing) — pairing UI (add-device code), device list; sync loop wiring
```

New dependencies (all MIT/Apache-2.0 unless noted): `chacha20poly1305`, `age`,
`x25519-dalek` (BSD-3-Clause), `argon2`, `hkdf`, `spake2`, `uhlc` (optional), `iroh`.
No C bindings.

**Sync unit:** `{ id: UUID, hlc, epoch, ciphertext }` records exchanged over the iroh QUIC
channel. Each device keeps an append-only outbound log keyed by `device-id + counter`;
peers pull new records when connected, decrypt, LWW-merge by HLC into local SQLite. (The
same record shape drops straight onto a future relay/object-store without change.)

**Threat model covered:** no third party in the default path (LAN-only); transport E2E-
encrypted (iroh QUIC, dial-by-pubkey); content E2E-encrypted at rest (XChaCha20); MITM-
resistant pairing (SPAKE2); revocation via allowlist + group-key rotation. **Deferred /
not covered:** forward secrecy / post-compromise security (would need OpenMLS — owner
chose to defer); cross-network + offline-device sync (would need the relay); traffic-
metadata privacy.

---

## Suggested implementation phasing

1. **crates/crypto** — payload AEAD (XChaCha20) + age group-key wrap + key rotation +
   unit tests (no network). Pure local, fully testable on Windows.
2. **store** — add `hlc` column + versioned sync envelope + migration; HLC LWW-merge logic
   + tests.
3. **crates/sync** — iroh node bring-up, mDNS discovery, QUIC channel; push/pull of the
   encrypted record log; LWW-merge integration tests (two in-process nodes).
4. **Pairing** — SPAKE2 add-device flow + device allowlist (iroh node id = device key);
   desktop settings UI (show code on A, enter on B).
5. **Wire the sync loop** into the app; device-list management (add / revoke).
6. **(Deferred)** WAN hole-punch + zero-knowledge relay for offline/cross-network;
   **(deferred)** OpenMLS if FS/PCS is ever required.

---

## Resolved decisions (owner, 2026-07-15)

- **Backend default: LAN-only via iroh** (mDNS + direct QUIC), zero third party.
  Cross-network / offline-device sync deferred to a future relay. ✅
- **Forward secrecy: deferred.** Ship shared group key + rotate-on-device-removal now;
  adopt OpenMLS later only if the threat model demands FS/PCS. ✅
