# Movo v0.1.1

Fixes and small improvements over v0.1.0.

**Platforms: Windows and macOS (Apple Silicon).** Both builds are unsigned; see
Install below.

## What's new

- **Time-ranged clear** — "Clear older than" (1 / 7 / 30 days) in History
  settings. Favorites and pinned snippets are always kept.
- **Global hotkey is now visible** — Settings shows the actual summon shortcut
  (e.g. `⌃⌥H · Auto`) instead of only "Auto".
- **Correct quick-select hint** — the footer shows `Ctrl 1-9` on Windows/Linux
  (it was showing the macOS ⌘ glyph everywhere).
- **Localized tray menu** — the tray right-click menu now follows the app
  language (Show / Pause capture / Quit translated).
- **Click the logo** to return to the main view from Settings.
- **Cleaner settings copy** — trimmed redundant hints and a macOS-specific
  example that didn't fit Windows.

## Install

- **Windows** — `Movo_0.1.1_x64-setup.exe` (or the `.msi`). Not code-signed, so
  SmartScreen may warn about an unknown publisher: *More info → Run anyway*.
- **macOS (Apple Silicon)** — `Movo_0.1.1_aarch64.dmg`. Not signed or notarized:
  **right-click the app → Open**, then confirm. For one-keystroke auto-paste,
  grant Movo permission under *System Settings → Privacy & Security →
  Accessibility* (Movo prompts with a shortcut to this when needed).

## Roadmap

- Code signing: Windows Authenticode and macOS Developer ID + notarization.
- Auto-update (plumbing ships but is disabled until signing keys are set up).
- Linux clipboard-change detection (currently a stub).
- Cross-network sync via a relay (today's sync is LAN-only by design).

---

## 中文摘要

v0.1.1 —— 在 v0.1.0 基础上的修复与小改进(**Windows + macOS Apple 芯片**):
按时间清除历史(1/7/30 天,保留收藏与置顶);设置显示实际全局热键;底部速选
提示在 Windows 正确显示 Ctrl;托盘菜单跟随语言(中文);设置页点 logo 返回主界面;
精简若干冗余文案。两个包均未签名(Windows 走"仍要运行";macOS 右键"打开")。
