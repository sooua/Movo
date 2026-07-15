# Phase 5 — Cloud relay sync via commodity storage (design + research)

> Status: **DEFERRED** (owner, 2026-07-16). Owner chose to keep the realtime LAN
> path (iroh, step 5, already shipped) and postpone cloud / cross-network sync.
> This doc is the preserved research to resume from later — no code was written.
> Facts verified against crates.io / docs.rs on 2026-07-16.
>
> When resumed, the realtime-WAN alternative to compare against this object-store
> approach: **iroh hole-punching + relay** (n0 relay or self-hosted) — near-
> realtime cross-network, but needs a relay in the path (still zero-knowledge
> since payloads stay E2E-encrypted). Object-store trades latency for zero infra.

## Goal

Add the cross-network / offline-device sync the LAN (iroh) path can't cover
(design decision 2 deferred this). A device pushes its **encrypted** log to
shared cloud storage; other devices pull + LWW-merge when they come online. The
store only ever holds ciphertext (XChaCha20 under the group key) → **zero-
knowledge by construction**, independent of the provider.

Requested backends: Cloudflare (R2), GitHub gist, Google Drive, OneDrive,
WebDAV, S3-compatible. Several collapse: **S3-compatible covers Cloudflare R2,
Backblaze B2, MinIO, garage, AWS S3, Wasabi**; WebDAV covers Nextcloud/ownCloud.

## Decision — one abstraction crate, not six hand-rolled backends

| Option | Coverage | License | Maint. (2026-07) | Verdict |
|---|---|---|---|---|
| **OpenDAL** `opendal` 0.58 | S3/R2/B2/MinIO/garage, WebDAV, Google Drive, OneDrive, GitHub, GCS, Dropbox… one API, built-in auth | Apache-2.0 | Active (Apache), 11.8M dl | **Chosen.** Single dep, Rust-native, ciphertext in/out = zero-knowledge regardless of backend. |
| Per-backend crates (rust-s3 + reqwest_dav + octocrab + google-drive3 + graph…) | needs 5-6 deps + 5-6 auth flows | mixed | varies | Big maintenance surface, reinvents auth. Reject. |
| rclone subprocess | all | MIT | active | Bundling a Go binary; cross-platform distribution burden. Reject. |
| arrow `object_store` | S3/GCS/Azure/HTTP only | Apache-2.0 | active | No Drive/OneDrive/GitHub. Too narrow. Reject. |

**Gist note:** OpenDAL has no gist service; its `github` service is the repo
Contents API. Use a **private GitHub repo** instead of a gist (gists have tight
size/rate limits and aren't an object store).

## Architecture — object-store store-and-forward

Reuses the existing sealed `SyncRow` format (design: "same record shape drops
straight onto an object store"). Coexists with the iroh LAN path; both feed the
same SQLite store and `Store::merge` is LWW-idempotent, so double-delivery is
harmless.

**Object layout** under a user prefix (default `movo/`):
```
movo/log/<device-id>/<max-hlc>.bin   # one segment per push: bincode(Vec<sealed SyncRow>)
```
- **push**: `changes_since(push_cursor)` → seal each row under the group key
  (AAD `movo/remote/1`) → write one segment named by the batch's max HLC (HLC
  hex sorts lexicographically = time order). Advance `push_cursor`.
- **pull**: `list` all segments, skip our own dir, download any segment whose
  name (HLC) exceeds `pull_cursor[peer]`, decrypt + merge, advance the cursor.
- Cursors persist in `sync_meta` (`remote_push:<id>`, `remote_pull:<id>:<peer>`).

**Config** lives locally only (never synced): S3 = endpoint/region/bucket/keys;
WebDAV = endpoint/user/pass; GitHub = token/owner/repo. Secrets never leave the
device and are never returned to the frontend (only sanitized summaries).

**Pairing** stays LAN/iroh (SPAKE2) for now — cloud only carries the ongoing
encrypted log once devices already share a group key.

## Batches (owner, 2026-07-16)

1. **Batch 1 (this):** S3-compatible + WebDAV + GitHub. No OAuth — paste keys.
2. **Batch 2:** Google Drive + OneDrive. OAuth via **pasted access/refresh
   token** first (no embedded client secret); in-app browser OAuth later.

ponytail: no segment compaction in v1 (segments accumulate); operators rebuilt
per sync round (cheap vs a 30s interval). Add compaction / operator caching if
object counts or latency ever bite.
