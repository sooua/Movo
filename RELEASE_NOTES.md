# Movo v0.1.0

First public release. A fast, local-first clipboard history manager.

**Platform: Windows.** macOS support is present in the code but not yet
device-verified; Linux clipboard capture is not implemented yet. See the
roadmap below.

## Features

- **Clipboard history** — text, URLs, rich text (HTML), images, and copied
  files, captured automatically and searchable (full-text).
- **Keyboard-driven overlay** — summon with a global hotkey, arrow-key / number
  select, paste back with one keystroke.
- **Rich text & files** — copying formatted text keeps its HTML so paste-back
  restores formatting; copied files re-paste as real files.
- **Pin & snippets** — pin items to the top; author reusable snippets that never
  auto-expire.
- **Favorites, retention & disk usage** — favorite items, cap history by count
  or age, see how much disk history uses.
- **Pause capture** — stop recording from the tray or settings when you need to.
- **App-lock PIN** — gate the UI behind a PIN (Argon2id verifier).
- **Device sync (LAN, opt-in)** — pair devices with a short code and sync
  history over the local network, end-to-end encrypted (XChaCha20-Poly1305 +
  age). Near-instant: changes push on copy, and the receiver refreshes live.
- **Privacy by default** — everything stays local; private keys are never
  stored, tokens/passwords are flagged and excluded from sync, and password
  managers are excluded from capture. No telemetry. See PRIVACY.md.
- **Light & dark themes**, English and Simplified Chinese.

## Install

Download the installer from the assets below and run it.

> This build is **not code-signed**, so Windows SmartScreen may warn about an
> unknown publisher. Choose *More info → Run anyway*, or verify the download
> yourself. Signed builds are planned.

## Roadmap

- Code signing (Windows Authenticode) to remove the SmartScreen warning.
- Auto-update (the plumbing ships in this build but is disabled until signing
  keys are set up).
- macOS: on-device verification and signing/notarization.
- Linux: implement clipboard-change detection (currently a stub).
- Cross-network sync via a relay (today's sync is LAN-only by design).

---

## 中文摘要

Movo 首个公开版本 —— 本地优先的剪贴板历史工具(**当前仅 Windows**)。
支持文本/链接/富文本/图片/文件历史、全局热键浮层、置顶与片段、收藏与保留策略、
暂停捕获、应用锁 PIN、**局域网端到端加密多端同步(复制即推、接收实时刷新)**。
隐私优先:全部本地存储,私钥不存、密钥/密码标记且不同步,无遥测。
此包**未代码签名**,SmartScreen 可能提示"未知发布者",选"更多信息 → 仍要运行"。
