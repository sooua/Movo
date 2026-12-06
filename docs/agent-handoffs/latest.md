# 交接

## 产品任务

用户复制文字、链接、图片或文件后，唤起 Movo，找到那一条并贴回当前应用；再次打开时条目还在。这次修的是找的时候筛丢、唤起时停在设置、以及删完后高亮滑到另一条。

## 已完成

- 筛选在 200 条上限之前生效。点「图片 / 密钥 / 收藏」会查这种条目，而不是只在最近一页里过滤。`crates/store/src/lib.rs` 的 `HistoryScope`，`apps/desktop/src-tauri/src/lib.rs` 的 `search_items` 增加 `filter`，`apps/desktop/src/App.tsx` 把当前筛选传下去。
- 窗口再次显示时，先保存设置里还没提交的保留条数，再回到历史。Enter 贴的是历史，不是设置页。`overlay-shown`
- 删除或取消收藏后，记住补上的那一条。之后新复制进来的内容不会把高亮挪走，Enter 不会贴错。
- 没有可预览的条目时，去掉「选择一项预览」，列表铺满窗口。搜索框有内容时，底部 Esc 显示「清除」。粘贴按钮放到预览上方，挨着当前条目。图片行同时显示预览文字。PIN 错误用 `alert`。排除应用和设备的移除按钮带上名称。

## 不要重做

- 不要把粘贴改成更新 `updated_at`。那会让本机粘贴覆盖另一台设备更新的收藏。
- 不要把单击列表改成直接粘贴。点错会关掉窗口并把内容注入上一个应用。
- 应用锁 PIN 不加密数据库，这是既有设计。
- Linux 剪贴板监听仍是桩。
- 底部快捷键提示先留着。Esc 的文案已经和「先清除搜索、再关闭」对齐；整行删掉还没有用户数据。

## 验证

- `pnpm --filter movo-desktop exec tsc --noEmit`
- `pnpm --filter movo-desktop exec vite build`
- `pnpm --filter movo-desktop exec playwright test`：24 通过。界面是真实 React，Tauri 为 localStorage 替身，不碰系统剪贴板。
- `cargo +stable test -p movo-store --lib`：26 通过。本机默认 rustc 1.83 编不过锁文件里的 edition 2024 依赖，用的是 stable 1.100.1。
- `cargo +stable check -p movo` 没编过：环境缺少 GTK（`gdk-sys`）。`search_items` 只是把 `filter` 交给已测过的 `search_scoped`。
- 截图：`/opt/cursor/artifacts/movo-ux/before/` 与 `after/`（主界面、搜索无结果、设置、520px）。

## 后续

- 粘贴是否应该让该条回到列表顶部，需要真实多设备数据，避免覆盖对端更新。
- 旧版本已经同步出去的敏感条目，不会因为过滤规则从对端消失。
- 每种筛选仍然最多返回 200 条；更早的要靠搜索。是否要分页，需要真实历史长度。
- 配对页的令牌和配对码输入框还没有关联到可见标签。低频，未改。
