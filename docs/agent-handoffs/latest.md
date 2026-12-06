# 交接

## 产品任务

历史超过一页时，用户要知道后面还有，并用搜索找到。截图识别不能挡住下一次复制。配对时，令牌和配对码的输入框要连着可见的说明。

## 已完成

- 列表最多 200 条时，底部写「只显示最近 200 条，更早的用搜索」，标题计数变成 `200+`。筛选之后不足 200 条就不显示这句。`Store::search_page`，`search_items` 返回 `{ items, truncated }`，`apps/desktop/src/App.tsx`。
- 截图识别改到捕获线程之外。图片先出现，识别完成后列表再补上文字。同步推送也等这次识别结束；若对端先收到没有文字的图片，后到的文字会补上并可以搜索。`apps/desktop/src-tauri/src/lib.rs` 的捕获回调，`Store::merge`。
- 配对页的令牌和 6 位配对码输入框连上了旁边的文字标签。

## 不要重做

- 不要因为粘贴或补上识别文字去改 `updated_at`。
- 不要让图片的识别文字在默认粘贴时取代图片。
- 不要把 PIN 做成数据库加密。不要在没有证书的情况下打开自动安装。
- 不要做单击粘贴、Linux 剪贴板监听、分组或关键词片段。
- 补文字时只填对方还是空的 `plain_text`，不要覆盖已经有的正文。

## 验证

- `pnpm --filter movo-desktop exec tsc --noEmit`
- `pnpm --filter movo-desktop exec vite build`
- `pnpm --filter movo-desktop exec playwright test`：30 通过。超过 200 条时出现提示和 `200+`；图片筛选后提示消失。配对输入框能用可见名称找到。
- `cargo +stable test -p movo-store --lib`：32 通过。含 `search_page_reports_a_row_past_the_limit` 和 `merge_fills_image_text_that_arrives_later`。
- 识别线程在 Tauri 捕获回调里。`cargo +stable check -p movo` 仍会因缺少 GTK 停在 `gdk-sys`，这段没有在本机编过。

## 后续

- 在一台装了中文语言包的 Windows 和一台 Mac 上，对一张带字的截图确认能搜到，并且复制下一张时历史不被卡住。
- 超过 6MB 的图仍跳过识别。
- 分组和关键词片段仍未做。
