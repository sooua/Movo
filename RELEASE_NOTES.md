# Movo v0.1.0

First public release. A fast, local-first clipboard history manager.

**Platforms: Windows and macOS (Apple Silicon).** Both builds are **unsigned**
and macOS is **not yet device-verified** — see Install and Roadmap below. Linux
clipboard capture is not implemented yet.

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

- **Windows** — `Movo_0.1.0_x64-setup.exe` (or the `.msi`). Not code-signed, so
  SmartScreen may warn about an unknown publisher: choose *More info → Run
  anyway*.
- **macOS (Apple Silicon)** — `Movo_0.1.0_aarch64.dmg`. Not signed or notarized,
  so Gatekeeper will block it on first launch: **right-click the app → Open**,
  then confirm. To enable one-keystroke auto-paste, grant Movo permission under
  *System Settings → Privacy & Security → Accessibility* (Movo shows a prompt
  with a shortcut to this the first time it needs it).

> macOS is a first cut and not yet verified on a wide range of devices —
> feedback welcome.

## Roadmap

- Code signing: Windows Authenticode (removes the SmartScreen warning) and macOS
  Developer ID + notarization (removes the Gatekeeper block).
- Auto-update (the plumbing ships in this build but is disabled until signing
  keys are set up).
- Linux: implement clipboard-change detection (currently a stub).
- Cross-network sync via a relay (today's sync is LAN-only by design).

---

## 中文摘要

Movo 首个公开版本 —— 本地优先的剪贴板历史工具(**Windows + macOS Apple 芯片**)。
支持文本/链接/富文本/图片/文件历史、全局热键浮层、置顶与片段、收藏与保留策略、
暂停捕获、应用锁 PIN、**局域网端到端加密多端同步(复制即推、接收实时刷新)**。
隐私优先:全部本地存储,私钥不存、密钥/密码标记且不同步,无遥测。
两个包**均未签名**:Windows 见 SmartScreen"未知发布者"选"仍要运行";
macOS 未签名未公证,首次**右键 → 打开**绕过 Gatekeeper,自动粘贴需在
系统设置 → 隐私与安全性 → 辅助功能授权(mac 为首个版本,未广泛验证)。
