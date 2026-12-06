# 交接

## 产品任务

用户复制文字、链接、图片或文件后，唤起 Movo，找到那一条并贴回当前应用；再次打开时条目还在。这次优化的是找完之后的恢复和「只复制、不注入粘贴」。

## 已完成

- 搜索框有内容时，Esc 先清空并回到完整列表，再按一次才关闭。关闭按钮和空搜索时的 Esc 仍关闭窗口。`apps/desktop/src/App.tsx`
- 搜索框在有内容时显示「清除搜索」，清空后焦点留在搜索框。
- 筛选保持一行，标签不再被折成两行；新建片段按钮固定在筛选右侧。`apps/desktop/src/styles.css`
- 预览区增加「复制」。它调用已有的 `copy_item`，把内容放上剪贴板，不隐藏窗口，也不发送 Ctrl/Cmd+V。Ctrl/Cmd+C 同样；搜索框里选中了文字时仍复制那段文字。

## 不要重做

- 不要把粘贴改成更新 `updated_at`。那会让本机粘贴覆盖另一台设备更新的收藏。
- 不要把单击列表改成直接粘贴。点错会关掉窗口并把内容注入上一个应用。
- 应用锁 PIN 不加密数据库，这是既有设计。
- Linux 剪贴板监听仍是桩。

## 验证

- `pnpm --filter movo-desktop exec tsc --noEmit`
- `pnpm --filter movo-desktop exec vite build`
- `pnpm --filter movo-desktop exec playwright test`：20 通过。界面是真实 React，Tauri 为 localStorage 替身，不碰系统剪贴板。
- 截图：`/opt/cursor/artifacts/movo-ux/`（主界面、搜索无结果、设置、520px）。

## 后续

- 粘贴是否应该让该条回到列表顶部，需要真实多设备数据，避免覆盖对端更新。
- 旧版本已经同步出去的敏感条目，不会因为这次过滤而从对端消失。
