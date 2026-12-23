# Movo

Lightweight, local-first clipboard history. Fast, quiet, private.

**Download:** [latest release](https://github.com/sooua/Movo/releases/latest)
(Windows x64). See [RELEASE_NOTES.md](RELEASE_NOTES.md) for what's new and how to
install, and [PRIVACY.md](PRIVACY.md) for what is stored and what leaves your
device.

## Features

- History of text, rich text, links, images and files, without duplicates.
- Search inside words, in the text of images (OCR), and by app, group or date.
- Plain paste, edit before paste (trim, join lines, change case,
  turn rich text into Markdown), paste several items in turn, drag out.
- Snippets with groups, variables and abbreviations that expand in any app.
- Sensitive items are masked and can expire; an optional PIN locks the window.
- Encrypted backups, and end-to-end encrypted sync between paired devices on the
  same network.
- Optional AI actions through any OpenAI-compatible endpoint, hosted or local.

Press `?` in the app for all shortcuts.

## Platforms

| | Windows | macOS |
|---|---|---|
| Status | Released | Code builds, but not verified on a device; no 1.0 build |
| OCR, text expander | Yes | Not yet |

Linux is not supported: clipboard change detection there is a stub.

## Stack

Tauri 2 · Rust · React + TypeScript + Vite · SQLite (bundled).

```
crates/clipboard   clipboard capture, source app and icon, OCR
crates/store       SQLite history, search index, dedup
crates/crypto      encryption for sync and backups, device pairing
crates/sync        sync between paired devices on the local network
apps/desktop       Tauri shell + React overlay
```

## Develop

```bash
pnpm install
pnpm tauri dev                                # run the app
cargo test --workspace                        # Rust tests
pnpm --filter movo-desktop exec tsc --noEmit  # type check
pnpm --filter movo-desktop test:e2e           # UI tests against a mock backend
```

## License

MIT
