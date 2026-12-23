# Movo v1.0.0

The first stable release. A new interface, a set of new clipboard tools, and
faster history on large databases.

**Platform: Windows (x64).** The build is unsigned; see Install below. There is
no macOS build of this version, because it has not been verified on a Mac yet;
macOS stays on 0.1.1 for now.

## Upgrading from 0.1.x

- Your history, favorites, pinned items and settings are kept.
- After the update the search index is rebuilt once in the background (about half
  a minute for a 770 MB history). You can use Movo meanwhile, but searches inside
  words or in images may miss items until it is done.
- 0.1.1 on Windows offers this update in Settings.

## What's new

### Interface

- Redesigned history, detail pane, settings and dialogs, in light and dark.
- Relative times ("5 min ago", "yesterday"), sections for pinned, favorites,
  today and earlier, and search terms highlighted in the list and detail.
- Image rows show a thumbnail and their first line of recognized text.
- Files show name and folder, with **Open** and **Show in folder**.
- Code keeps its line breaks in a monospace block; JSON is formatted by default.
- Small windows stack the detail pane under the list.
- Press `?` for the full list of shortcuts.

### Pasting

- **Plain paste**: Shift+Enter, or the button on rich-text items.
- **Edit before paste**: Ctrl+E opens the text to change, paste, copy or save
  as a snippet.
- **Multi-select**: Ctrl/Shift-click or Shift+arrows, then merge, copy, delete,
  or paste one by one with each Ctrl+V.
- **Drag out**: text and links drag as text, images and files as real files.

### Snippets

- Groups, and `{date}` `{time}` `{datetime}` `{clipboard}` variables.
- **Text expander (Windows)**: type an abbreviation such as `;addr` in any app
  to replace it with the snippet. Off by default.

### Finding things

- Search finds the middle of a word, not just its start, and also matches group
  names, app names and snippet abbreviations.
- A date filter: today, last 7 days, last 30 days.
- Only the first 4 MB of an item is searchable (the first 1 MB for the middle of
  a word). Copy and paste are not affected.
- Filters: all, text, links, images, files, sensitive, plus a favorites-only
  switch and a filter by source app or snippet group.
- **OCR (Windows)**: text in copied images becomes searchable.
- The list loads 200 items at a time and fetches more as you scroll.
- Opening Movo with a large history is much faster (the first page went from
  about 450 ms to 3 ms on 28,000 items).

### Privacy and safety

- Sensitive items (keys, tokens, passwords) are masked in the list and detail;
  click **Show** to see them. They can expire automatically after 1 minute to
  1 day.
- Content an app marks as concealed (password managers) is no longer captured.
- **Encrypted backups** to any folder, on demand or daily/weekly, keeping the
  newest 10. Sensitive items are left out.

### AI actions

- Summarize, translate, rewrite or run your own instruction through any
  OpenAI-compatible endpoint, hosted or local (for example Ollama).
- The API key stays in the system keychain. Sensitive items are never sent.

## Install

- **Windows**: `Movo_1.0.0_x64-setup.exe` (or the `.msi`). Not code-signed, so
  SmartScreen may warn about an unknown publisher: *More info → Run anyway*.

## Roadmap

- A verified macOS build, then OCR and the text expander there.
- Code signing.
- Linux clipboard-change detection (currently a stub).
- Cross-network sync via a relay (today's sync is LAN-only by design).

---

## 中文摘要

v1.0.0 是第一个正式版，**只提供 Windows（x64）**。这个版本还没有在 Mac 上验证过，所以 macOS 暂时停留在 0.1.1。

- **升级**：历史、收藏、置顶和设置都会保留。更新后会在后台重建一次搜索索引（770 MB 的历史约需半分钟），期间可以正常使用，但按词的中间部分或图片里的文字可能搜不全。Windows 上 0.1.1 的用户可以在设置里直接更新。
- **界面**：历史、详情、设置和弹窗全部重做，支持浅色和深色。时间显示为「5 分钟前 / 昨天」，列表按置顶、收藏、今天、更早分段，搜索词会高亮。图片显示缩略图和识别出的文字。文件条目可以直接打开，或在文件夹中显示。代码保留换行，JSON 默认格式化。窗口较窄时详情显示在列表下方。按 `?` 可以查看全部快捷键。
- **粘贴**：纯文本粘贴（Shift+Enter）；粘贴前编辑（Ctrl+E）；多选后可以合并、复制、删除，或者每按一次 Ctrl+V 依次粘贴一条；可以把条目拖到别的应用里。
- **片段**：支持分组和 `{date}` `{time}` `{datetime}` `{clipboard}` 变量。文本扩展（仅 Windows，默认关闭）：在任意应用里输入缩写，自动替换成对应片段。
- **查找**：可以搜到词的中间部分，也能按分组名、应用名和片段缩写搜索，并可按日期筛选。每条内容只有前 4 MB 可以搜索（按词的中间部分搜索为前 1 MB），复制和粘贴不受影响。可以按类型筛选，也可以只看收藏，或按来源应用、片段分组筛选。图片里的文字可以搜索（仅 Windows）。列表滚动时自动加载更多；历史很多时打开明显更快。
- **隐私**：密钥、令牌、密码等敏感内容默认遮挡显示，可设置自动过期；密码管理器标记为隐藏的内容不会被记录。支持加密备份到任意文件夹，备份不包含敏感内容。
- **AI**：可以接入任意兼容 OpenAI 的接口，用来总结、翻译、改写或执行自定义指令。API 密钥保存在系统钥匙串里，敏感内容不会发送出去。
- 安装包没有签名：Windows 提示未知发布者时，点「更多信息」→「仍要运行」。
