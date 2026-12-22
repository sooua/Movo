// Screenshots of the main screens, with sample data close to real use.
// Usage: pnpm dev:e2e, then node e2e/snap.mjs <dir> [light|dark] [screen...]
// SNAP_LANG=en switches the language.
import { chromium } from "@playwright/test";
import { mkdir } from "node:fs/promises";

const [out, theme = "light", ...only] = process.argv.slice(2);
if (!out) {
  console.error("usage: node e2e/snap.mjs <dir> [light|dark] [screen...]");
  process.exit(1);
}
await mkdir(out, { recursive: true });

const now = Date.now();
const MIN = 60_000;
const DAY = 86_400_000;
let n = 0;
/** One clip, `age` ms old. */
const clip = (text, source_app, age, more = {}) => ({
  id: `i${++n}`,
  content_hash: `h${n}`,
  kind: "text",
  preview_text: text.split("\n").join(" "),
  plain_text: text,
  has_image: false,
  has_html: false,
  source_app,
  is_favorite: false,
  is_pinned: false,
  is_sensitive: false,
  secret_kind: "",
  created_at: now - age,
  updated_at: now - age,
  ...more,
});

const items = [
  clip("你好，附件是本月的对账单，请查收。\n如有问题随时联系我。", "snippet", 3 * DAY, { is_pinned: true, label: "邮件", abbrev: ";bill" }),
  clip("pnpm tauri build --target x86_64-pc-windows-msvc", "WindowsTerminal.exe", 2 * DAY, { is_favorite: true }),
  clip("周四下午三点评审新版设置页，会前把原型链接发到群里，顺便确认同步功能的上线时间。", "WeChat.exe", 20_000, { has_html: true }),
  clip("https://tauri.app/develop/calling-rust/", "chrome.exe", 4 * MIN, { kind: "url" }),
  clip('{"name":"movo","version":"1.0.0","private":true,"window":{"width":1040,"height":860}}', "Code.exe", 12 * MIN),
  clip("ghp_" + "EXAMPLE0".repeat(4) + "8B4a", "chrome.exe", 25 * MIN, { is_sensitive: true, secret_kind: "github" }),
  clip("export function relTime(ms: number, tr: Tr, now = Date.now()): string {\n  const s = Math.max(0, Math.floor((now - ms) / 1000));\n  if (s < 60) return tr(\"rel_now\");\n  return fill(tr(\"rel_min\"), { n: Math.floor(s / 60) });\n}", "Code.exe", 48 * MIN),
  clip("#3B82F6", "Figma.exe", 70 * MIN),
  clip("C:\\Users\\me\\Documents\\2026 年度预算.xlsx\nC:\\Users\\me\\Documents\\合同扫描件.pdf", "explorer.exe", 90 * MIN, { kind: "files", preview_text: "2026 年度预算.xlsx, 合同扫描件.pdf" }),
  clip("hello@example.com", "Outlook.exe", 1 * DAY),
  clip("会议纪要：1. 确认首页改版范围 2. 数据迁移放到下周 3. 性能问题由后端跟进", "Notion.exe", 1 * DAY + 5 * MIN),
  clip("SELECT id, name FROM users WHERE created_at > '2026-01-01' ORDER BY id DESC;", "Code.exe", 1 * DAY + 9 * MIN),
  clip("https://github.com/motiondivision/motion", "chrome.exe", 4 * DAY, { kind: "url" }),
  clip("The quick brown fox jumps over the lazy dog", "Notion.exe", 5 * DAY),
  clip("上海市浦东新区世纪大道 100 号", "WeChat.exe", 6 * DAY),
];

const COLORS = { "WeChat.exe": "#22c55e", "chrome.exe": "#f59e0b", "Code.exe": "#3b82f6", "Figma.exe": "#a855f7", "Outlook.exe": "#0ea5e9", "WindowsTerminal.exe": "#334155" };
const icon = (c) => `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" rx="8" fill="${c}"/></svg>`)}`;

const browser = await chromium.launch({
  channel: "chrome",
  // Headless Chrome hides scrollbars; the app window does not.
  ignoreDefaultArgs: ["--hide-scrollbars"],
  args: ["--no-sandbox", "--disable-dev-shm-usage"],
});

/** A fresh window on the seeded history. */
async function open({ width = 1040, height = 860, seed = {} } = {}) {
  const page = await browser.newPage({ locale: "zh-CN", viewport: { width, height } });
  await page.addInitScript(
    ({ db, theme, icons, lang }) => {
      localStorage.setItem("movo-e2e-db", JSON.stringify(db));
      localStorage.setItem("movo-lang", lang);
      localStorage.setItem("movo-theme", theme);
      // The mock publishes itself while the app loads; add the icons as it does.
      let api;
      Object.defineProperty(window, "__movoE2E", {
        configurable: true,
        get: () => api,
        set: (v) => {
          api = v;
          Object.assign(v.appIcons, icons);
        },
      });
    },
    {
      theme,
      lang: process.env.SNAP_LANG ?? "zh",
      icons: Object.fromEntries(Object.entries(COLORS).map(([k, c]) => [k, icon(c)])),
      db: {
        items,
        config: { hotkey: null, excluded_apps: ["1Password.exe"], max_items: 1000, retention_days: 30, ai_base_url: "https://api.openai.com/v1", ai_model: "gpt" },
        pin: "",
        paused: false,
        autostart: true,
        devices: [],
        activeHotkey: "CommandOrControl+Alt+H",
        ...seed,
      },
    },
  );
  await page.goto("http://127.0.0.1:15420/");
  if (!seed.pin) await page.getByTestId("search").waitFor();
  return page;
}

const row = (page, text) => page.getByRole("option").filter({ hasText: text }).first();
const settings = (section) => async () => {
  const page = await open();
  await page.getByTestId("open-settings").click();
  await page.getByTestId(`nav-${section}`).click();
  return page;
};

/** Each returns the page to photograph. */
const SCREENS = {
  main: () => open(),
  text: async () => {
    const page = await open();
    await row(page, "周四下午").click();
    return page;
  },
  json: async () => {
    const page = await open();
    await row(page, "movo").click();
    return page;
  },
  files: async () => {
    const page = await open();
    await row(page, "预算").click();
    return page;
  },
  secret: async () => {
    const page = await open();
    await page.getByRole("option").nth(5).click();
    return page;
  },
  search: async () => {
    const page = await open();
    await page.getByTestId("search").fill("github");
    return page;
  },
  miss: async () => {
    const page = await open();
    await page.getByTestId("search").fill("没有这段内容");
    return page;
  },
  empty: () => open({ seed: { items: [] } }),
  multi: async () => {
    const page = await open();
    await row(page, "周四下午").click();
    await row(page, "tauri.app").click({ modifiers: ["Control"] });
    await row(page, "#3B82F6").click({ modifiers: ["Control"] });
    return page;
  },
  edit: async () => {
    const page = await open();
    await row(page, "周四下午").click();
    await page.getByTestId("edit").last().click();
    return page;
  },
  snippet: async () => {
    const page = await open();
    await page.getByTestId("new-snippet").click();
    return page;
  },
  shortcuts: async () => {
    const page = await open();
    await page.getByTestId("open-shortcuts").click();
    return page;
  },
  narrow: async () => {
    const page = await open({ width: 520, height: 700 });
    await row(page, "周四下午").click();
    return page;
  },
  lock: () => open({ seed: { pin: "1234" } }),
  "settings-general": settings("general"),
  "settings-history": settings("history"),
  "settings-ai": settings("ai"),
  "settings-backup": settings("backup"),
  "settings-devices": settings("devices"),
};

const queue = Object.entries(SCREENS).filter(([name]) => !only.length || only.includes(name));
/** Takes screens off the queue until it is empty; a few run side by side. */
async function worker() {
  for (let next = queue.shift(); next; next = queue.shift()) {
    const [name, make] = next;
    const page = await make();
    // Let entrances finish.
    await page.waitForTimeout(500);
    await page.screenshot({ path: `${out}/${name}.png` });
    await page.close();
  }
}
await Promise.all(Array.from({ length: 5 }, worker));

await browser.close();
console.log("wrote", out);
