# Privacy

Movo is a local-first clipboard history tool. This document describes exactly
what it captures, where that data lives, and what leaves your device.

## What Movo captures

- **Clipboard content** you copy while Movo is running: text, URLs, rich text
  (HTML), images, and copied file paths. Each entry records which application it
  came from and a timestamp.
- **Text in copied images** (Windows), recognized on your device so images can be
  searched. You can turn this off in Settings.

## Where it is stored

- Everything is stored **locally** in a SQLite database on your machine
  (`%APPDATA%/com.movo.app/history.db` on Windows).
- The database is **not encrypted at rest** — this is by design, so history is
  fast and always available. Anyone with access to your user account can read
  it. The optional app-lock PIN gates the Movo UI only; it does not encrypt the
  database.

## What Movo does *not* capture

- **Private keys and seed-phrase-shaped content are never stored** (dropped on
  capture).
- **Tokens, API keys, and high-entropy secrets are flagged as sensitive** and
  are **excluded from sync**.
- **Password managers** (1Password, Bitwarden, KeePass, Dashlane, LastPass,
  and others) are excluded from capture entirely. You can add your own app
  exclusions in Settings.

## What leaves your device

Your clipboard content **never leaves your device by default.** Three features
use the network, and only when you set them up or start them:

1. **Device sync (opt-in, after you pair two devices):**
   - Syncs your history to devices you have explicitly paired.
   - **End-to-end encrypted** (XChaCha20-Poly1305 payloads; keys distributed
     with the `age` X25519 construction). Pairing uses a short SPAKE2 code.
   - **Local network only** — devices discover each other over mDNS; there is no
     third-party relay server. Sensitive-flagged items are not synced.

2. **AI actions (opt-in, after you set up a provider):**
   - When you run an action, the text of that item (up to 20,000 characters) and
     the instruction are sent to the endpoint you configured. That provider's own
     privacy terms apply. A local server such as Ollama keeps them on your device.
   - Settings also asks that endpoint for its list of models.
   - Items flagged as sensitive are refused. The API key is kept in the system
     keychain and is only sent to the address it was saved for.

3. **Update check (when you start it in Settings):** contacts GitHub Releases to
   see whether a newer version exists, and downloads it if you install it. No
   history is sent.

**Encrypted backups** are written to the folder you choose. If that folder is
synced by a cloud service, the encrypted file goes there too. Sensitive items are
left out.

## No telemetry

Movo has no analytics, no crash reporting, and no tracking. It makes no network
requests other than the three above.

## Removing data

- Clear history (optionally keeping favorites) or export it from Settings.
- Deleting `%APPDATA%/com.movo.app/` removes all stored data and device
  pairings.
