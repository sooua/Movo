# 交接

## 产品任务

用户从网页或文档复制带格式的内容后，要能选择只贴纯文本。截图里的字要能搜到，识别在本机完成。应用锁和更新的说明要和实际能力一致。

## 已完成

- 纯文本粘贴。Shift+Enter，以及富文本、文件、已识别图片旁的「纯文本」。`paste_item` 增加 `plain`。格式写失败时改为写入纯文本，并提示「格式没贴上，已改为纯文本」。默认粘贴仍是文件、HTML、图片；图片在纯文本之前，识别出的字不会换成文字贴出去。`crates/store/src/lib.rs` 的 `paste_plan`，`apps/desktop/src-tauri/src/lib.rs`，`apps/desktop/src/App.tsx`。
- 截图文字。捕获后在本机识别，写入图片的 `plain_text` 并进入搜索，不改 `updated_at`。私钥不写入文字。令牌会标成敏感。Windows 用系统 OCR，macOS 用 Vision。这台 Linux 环境没有识别引擎，识别失败时图片仍在，只是搜不到字。`crates/clipboard/src/ocr.rs`，`Store::attach_recognized_text`。
- 应用锁文案改为：只挡住窗口，历史文件未加密。没有做数据库加密。
- 更新失败不再显示 `[object Object]`。未签名或没有可读原因时，提示到发布页下载。设置里始终有这句。没有伪造签名。

## 不要重做

- 不要因为粘贴或补上识别文字去改 `updated_at`。列表顺序和另一台设备的收藏不能被这次操作盖掉。
- 不要让图片的识别文字在默认粘贴时取代图片。
- 不要把 PIN 做成数据库加密。忘记 PIN 会丢历史，现有设计是明文库。
- 不要在没有证书的情况下打开自动安装。
- 不要做单击粘贴、Linux 剪贴板监听、分组或关键词片段。

## 验证

- `pnpm --filter movo-desktop exec tsc --noEmit`
- `pnpm --filter movo-desktop exec vite build`
- `pnpm --filter movo-desktop exec playwright test`：29 通过。界面是真实 React，Tauri 为 localStorage 替身。
- `cargo +stable test -p movo-store --lib`：新增识别文字可搜索、纯文本粘贴计划、私钥不入库、令牌标敏感。本机默认 rustc 1.83 编不过 edition 2024，用的是 stable。
- `cargo +stable test -p movo-clipboard --lib clean_keeps`
- `cargo +stable check -p movo-clipboard --target x86_64-pc-windows-msvc`
- `cargo +stable check -p movo-clipboard --target aarch64-apple-darwin`
- 上述两个目标只证明绑定能编过。没有在 Windows 或 Mac 上跑过一次真实识别。
- `cargo +stable check -p movo` 仍会在缺少 GTK 时停在 `gdk-sys`。

## 后续

- 在一台装了中文语言包的 Windows 和一台 Mac 上，对一张带字的截图确认能搜到，并且普通粘贴仍是图片。
- 识别在捕获线程上跑。很大的图会跳过（超过 6MB）。如果识别卡住捕获，再把它挪到单独线程。
- 每种筛选仍然最多 200 条。配对页输入框还没有关联到可见标签。
