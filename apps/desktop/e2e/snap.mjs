import { chromium } from "@playwright/test";
import { mkdir } from "node:fs/promises";

const out = process.argv[2];
if (!out) {
  console.error("usage: node e2e/snap.mjs <dir>");
  process.exit(1);
}
await mkdir(out, { recursive: true });

const now = Date.now();
const items = [
  {
    id: "a",
    content_hash: "ha",
    kind: "text",
    preview_text: "明天开会讨论预算",
    plain_text: "明天开会讨论预算",
    has_image: false,
    has_html: false,
    source_app: "Code.exe",
    is_favorite: false,
    is_pinned: false,
    is_sensitive: false,
    secret_kind: "",
    created_at: now - 5000,
    updated_at: now - 5000,
  },
  {
    id: "b",
    content_hash: "hb",
    kind: "url",
    preview_text: "https://example.com/docs",
    plain_text: "https://example.com/docs",
    has_image: false,
    has_html: false,
    source_app: "chrome.exe",
    is_favorite: true,
    is_pinned: false,
    is_sensitive: false,
    secret_kind: "",
    created_at: now - 8000,
    updated_at: now - 4000,
  },
  {
    id: "c",
    content_hash: "hc",
    kind: "text",
    preview_text: "deploy checklist",
    plain_text: "deploy checklist",
    has_image: false,
    has_html: false,
    source_app: "snippet",
    is_favorite: false,
    is_pinned: true,
    is_sensitive: false,
    secret_kind: "",
    created_at: now - 9000,
    updated_at: now - 3000,
  },
];

const browser = await chromium.launch({
  channel: "chrome",
  args: ["--no-sandbox", "--disable-dev-shm-usage"],
});
const page = await browser.newPage({
  locale: "zh-CN",
  viewport: { width: 1040, height: 860 },
  reducedMotion: "no-preference",
});
await page.addInitScript((seed) => {
  localStorage.setItem("movo-e2e-db", JSON.stringify(seed));
  localStorage.setItem("movo-lang", "zh");
  localStorage.setItem("movo-theme", "light");
}, {
  items,
  config: { hotkey: null, excluded_apps: [], max_items: null, retention_days: null },
  pin: "",
  paused: false,
  autostart: false,
  devices: [],
  activeHotkey: "CommandOrControl+Alt+H",
});
await page.goto("http://127.0.0.1:15420/");
await page.getByRole("option", { name: "明天开会讨论预算" }).waitFor({ timeout: 8000 }).catch(async () => {
  // Older UI rows are not options. Fall back to the visible text.
  await page.getByText("明天开会讨论预算").waitFor();
});
await page.screenshot({ path: `${out}/main.png` });

const search = page.getByPlaceholder("搜索剪贴板历史…");
await search.fill("没有这段内容");
await page.waitForTimeout(250);
await page.screenshot({ path: `${out}/search-miss.png` });
await search.fill("");
await page.getByRole("option", { name: "明天开会讨论预算" }).waitFor();

const settings = page.getByTitle("设置").or(page.getByRole("button", { name: "设置" }));
await settings.click();
await page.getByRole("button", { name: "历史" }).waitFor();
await page.screenshot({ path: `${out}/settings-general.png` });
await page.getByRole("button", { name: "历史" }).click();
await page.screenshot({ path: `${out}/settings-history.png` });

await page.setViewportSize({ width: 520, height: 700 });
await page.getByRole("button", { name: "显示 Movo" }).or(page.locator(".home-btn")).click();
await page.getByText("明天开会讨论预算").waitFor();
await page.screenshot({ path: `${out}/narrow.png` });

await browser.close();
console.log("wrote", out);
