# Movo

Lightweight, local-first clipboard history for macOS and Windows. Fast, quiet,
private. (Cross-device sync and end-to-end encryption are later phases; this
milestone is local only.)

## Status — phases 1–2 (local clipboard history)

- Captures **text / URL / image** from the system clipboard.
- Content normalization + SHA-256 dedup (no duplicate entries).
- SQLite history (survives restart), favorite / delete, client-side filter.
- Windows watcher is real and verified; **macOS watcher is written but not yet
  compiled/tested** — no Mac available in the build environment.

## Stack

Tauri 2 · Rust · React + TypeScript + Vite · SQLite (bundled).

```
crates/clipboard   platform clipboard capture (clipboard-rs + per-OS change counter)
crates/store       SQLite history + dedup
apps/desktop       Tauri shell + React overlay
```

## Develop

```bash
pnpm install
pnpm --filter movo-desktop tauri dev     # run the app
cargo test -p movo-clipboard -p movo-store   # core unit tests
```

## License

MIT
