import { expect, test, type Page } from "@playwright/test";

interface SeedItem {
  id: string;
  content_hash: string;
  kind: "text" | "url" | "image" | "files";
  preview_text: string;
  plain_text: string | null;
  has_image: boolean;
  has_html: boolean;
  source_app: string | null;
  is_favorite: boolean;
  is_pinned: boolean;
  is_sensitive: boolean;
  secret_kind: string;
  created_at: number;
  updated_at: number;
  ocr_text: string | null;
  label: string;
  abbrev: string;
}

function item(partial: Partial<SeedItem> & Pick<SeedItem, "id" | "preview_text">): SeedItem {
  const now = Date.now();
  return {
    content_hash: `h-${partial.id}`,
    kind: "text",
    plain_text: partial.preview_text,
    has_image: false,
    has_html: false,
    source_app: "Code.exe",
    is_favorite: false,
    is_pinned: false,
    is_sensitive: false,
    secret_kind: "",
    created_at: now,
    updated_at: now,
    ocr_text: null,
    label: "",
    abbrev: "",
    ...partial,
  };
}

const seeded = new WeakSet<Page>();

async function openHistory(page: Page, items: SeedItem[]) {
  if (!seeded.has(page)) {
    seeded.add(page);
    // Apply the seed from the URL once per payload. A reload keeps the query
    // string, so the same payload must not overwrite writes the UI already made.
    await page.addInitScript(() => {
      const raw = new URLSearchParams(location.search).get("e2e");
      if (!raw || sessionStorage.getItem("movo-applied") === raw) return;
      localStorage.setItem("movo-e2e-db", raw);
      localStorage.setItem("movo-lang", "zh");
      localStorage.setItem("movo-theme", "light");
      sessionStorage.setItem("movo-applied", raw);
    });
  }
  const payload = encodeURIComponent(
    JSON.stringify({
      items,
      config: { hotkey: null, excluded_apps: [], max_items: null, retention_days: null },
      pin: "",
      paused: false,
      autostart: false,
      devices: [],
      activeHotkey: "CommandOrControl+Alt+H",
    }),
  );
  await page.goto(`/?e2e=${payload}`);
  await expect(page.getByRole("combobox", { name: "搜索剪贴板历史…" })).toBeVisible();
}

function history(): SeedItem[] {
  const now = Date.now();
  return [
    item({ id: "old", preview_text: "old note", created_at: now - 40_000, updated_at: now - 40_000 }),
    item({ id: "mid", preview_text: "middle note", created_at: now - 30_000, updated_at: now - 30_000 }),
    item({ id: "new", preview_text: "newest note", created_at: now - 20_000, updated_at: now - 20_000 }),
    item({
      id: "zh",
      preview_text: "明天开会讨论预算",
      created_at: now - 10_000,
      updated_at: now - 10_000,
    }),
    item({
      id: "fav",
      preview_text: "favorite link",
      kind: "url",
      is_favorite: true,
      created_at: now - 8_000,
      updated_at: now - 8_000,
    }),
    item({
      id: "pin",
      preview_text: "deploy checklist",
      is_pinned: true,
      source_app: "snippet",
      created_at: now - 6_000,
      updated_at: now - 6_000,
    }),
  ];
}

async function pastes(page: Page): Promise<string[]> {
  return page.evaluate(() => window.__movoE2E.pastes.slice());
}

test("search selects the first match and Enter pastes it once; reload keeps the clip", async ({ page }) => {
  const now = Date.now();
  await openHistory(page, [
    item({ id: "second", preview_text: "预算终稿", created_at: now - 5000, updated_at: now - 5000 }),
    item({ id: "first", preview_text: "预算草案", created_at: now - 1000, updated_at: now - 1000 }),
    item({ id: "other", preview_text: "unrelated", created_at: now - 2000, updated_at: now - 2000 }),
  ]);
  const search = page.getByRole("combobox", { name: "搜索剪贴板历史…" });
  await search.press("ArrowDown");
  await expect(page.getByRole("option", { selected: true })).toContainText("unrelated");
  await search.fill("预算");
  await expect(page.getByRole("option", { name: /预算草案/ })).toBeVisible();
  await expect(page.getByRole("option", { name: /unrelated/ })).toHaveCount(0);
  await expect(page.getByRole("option", { selected: true })).toContainText("预算草案");
  await search.press("Enter");
  await expect.poll(() => pastes(page)).toEqual(["first"]);
  await page.reload();
  await expect(page.getByRole("option", { name: /预算草案/ })).toBeVisible();
  await expect(page.getByRole("option", { name: /预算终稿/ })).toBeVisible();
});

test("Enter during search pastes the first match when the window stays open", async ({ page }) => {
  await openHistory(page, history());
  await page.evaluate(() => {
    window.__movoE2E.searchDelayMs = 350;
  });
  const search = page.getByRole("combobox", { name: "搜索剪贴板历史…" });
  await search.fill("预算");
  await search.press("Enter");
  await expect.poll(() => pastes(page)).toEqual(["zh"]);
});

test("Enter during search pastes the match, and closing before it arrives pastes nothing", async ({ page }) => {
  await openHistory(page, history());
  await page.evaluate(() => {
    window.__movoE2E.searchDelayMs = 400;
  });
  const search = page.getByRole("combobox", { name: "搜索剪贴板历史…" });
  await search.fill("预算");
  await search.press("Enter");
  await page.getByRole("button", { name: "关闭" }).click();
  await expect(page.getByRole("option", { name: /明天开会讨论预算/ })).toBeVisible();
  await expect.poll(() => pastes(page)).toEqual([]);
  await page.evaluate(() => window.__movoE2E.showOverlay());
  await expect.poll(() => pastes(page)).toEqual([]);
});

test("a second paste started while the first is in flight is ignored", async ({ page }) => {
  await openHistory(page, history());
  await page.evaluate(() => {
    window.__movoE2E.pasteDelayMs = 400;
  });
  await page.evaluate(() => {
    const input = document.querySelector('input[data-testid="search"]');
    if (!input) throw new Error("search missing");
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  await expect.poll(() => pastes(page)).toEqual(["pin"]);
});

test("a failed paste keeps the query, shows an error, and a retry records one paste", async ({ page }) => {
  await openHistory(page, history());
  const search = page.getByRole("combobox", { name: "搜索剪贴板历史…" });
  await search.fill("预算");
  await expect(page.getByRole("option", { name: /明天开会讨论预算/ })).toBeVisible();
  await page.evaluate(() => {
    window.__movoE2E.failNextPaste = true;
  });
  await search.press("Enter");
  await expect(page.getByRole("status")).toContainText("粘贴失败");
  await expect(search).toHaveValue("预算");
  await expect.poll(() => pastes(page)).toEqual([]);
  await search.press("Enter");
  await expect.poll(() => pastes(page)).toEqual(["zh"]);
  await expect(page.getByRole("status")).toHaveCount(0);
});

test("Ctrl+Backspace while searching does not delete history", async ({ page }) => {
  await openHistory(page, history());
  const search = page.getByRole("combobox", { name: "搜索剪贴板历史…" });
  await search.fill("预算");
  await search.press("Control+Backspace");
  await search.fill("");
  await expect(page.getByRole("option", { name: /明天开会讨论预算/ })).toBeVisible();
  await expect(page.getByRole("option", { name: /deploy checklist/ })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("option", { name: /明天开会讨论预算/ })).toBeVisible();
});

test("delete can be undone and the clip survives a reload", async ({ page }) => {
  await openHistory(page, history());
  await page.getByRole("option", { name: /deploy checklist/ }).click();
  await page.getByRole("button", { name: "删除" }).click();
  await expect(page.getByRole("option", { name: /deploy checklist/ })).toHaveCount(0);
  await page.getByRole("button", { name: "撤销" }).click();
  await expect(page.getByRole("option", { name: /deploy checklist/ })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("option", { name: /deploy checklist/ })).toBeVisible();
});

test("clear history keeps favorites and pins", async ({ page }) => {
  await openHistory(page, history());
  await page.getByRole("button", { name: "设置" }).click();
  await page.getByRole("button", { name: "历史", exact: true }).click();
  const row = page.locator(".row", { hasText: "保留收藏和置顶" });
  await row.getByRole("button", { name: "清空" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "清空" }).click();
  await expect(page.getByRole("status")).toContainText("已清除");
  await page.getByRole("button", { name: "完成" }).click();
  await expect(page.getByRole("option", { name: /deploy checklist/ })).toBeVisible();
  await expect(page.getByRole("option", { name: /favorite link/ })).toBeVisible();
  await expect(page.getByRole("option", { name: /old note/ })).toHaveCount(0);
  await expect(page.getByRole("option", { name: /明天开会讨论预算/ })).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole("option", { name: /deploy checklist/ })).toBeVisible();
  await expect(page.getByRole("option", { name: /old note/ })).toHaveCount(0);
});

test("a retention limit is saved when leaving settings and still applied after reload", async ({ page }) => {
  await openHistory(page, history());
  await page.getByRole("button", { name: "设置" }).click();
  await page.getByRole("button", { name: "历史", exact: true }).click();
  const max = page.getByRole("spinbutton", { name: "最大条数" });
  await max.fill("1");
  await page.getByRole("button", { name: "完成" }).click();
  await expect(page.getByRole("option", { name: /deploy checklist/ })).toBeVisible();
  await expect(page.getByRole("option", { name: /favorite link/ })).toBeVisible();
  await expect(page.getByRole("option", { name: /明天开会讨论预算/ })).toBeVisible();
  await expect(page.getByRole("option", { name: /newest note/ })).toHaveCount(0);
  await expect(page.getByRole("option", { name: /old note/ })).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole("option", { name: /newest note/ })).toHaveCount(0);
  await page.getByRole("button", { name: "设置" }).click();
  await page.getByRole("button", { name: "历史", exact: true }).click();
  await expect(page.getByRole("spinbutton", { name: "最大条数" })).toHaveValue("1");
});

test("a hotkey that fails to register is not stored by the next settings save", async ({ page }) => {
  await openHistory(page, history());
  await page.getByRole("button", { name: "设置" }).click();
  await page.evaluate(() => {
    window.__movoE2E.failNextHotkey = true;
  });
  await page.getByRole("button", { name: "录制" }).click();
  await page.getByRole("button", { name: "按下按键…" }).press("Control+Shift+K");
  await expect(page.getByRole("status")).toContainText("全局热键");
  await expect(page.getByText("Ctrl + Shift + K")).toHaveCount(0);
  await page.getByRole("button", { name: "历史", exact: true }).click();
  await page.getByPlaceholder("应用名，如 chrome").fill("notepad.exe");
  await page.getByRole("button", { name: "添加" }).click();
  await expect(page.getByText("notepad.exe")).toBeVisible();
  const hotkey = await page.evaluate(() => {
    const raw = localStorage.getItem("movo-e2e-db");
    return raw ? (JSON.parse(raw).config.hotkey as string | null) : "missing";
  });
  expect(hotkey).toBeNull();
});

test("a short PIN is rejected and a valid PIN gates the history", async ({ page }) => {
  await openHistory(page, history());
  await page.getByRole("button", { name: "设置" }).click();
  await page.getByRole("button", { name: "设置 PIN" }).click();
  const pin = page.getByLabel("新 PIN");
  await pin.fill("12");
  await page.getByRole("button", { name: "保存" }).click();
  await expect(pin).toHaveAccessibleDescription(/请输入至少 4 位数字/);
  await expect(pin).toBeVisible();
  await pin.fill("1234");
  await page.getByRole("button", { name: "保存" }).click();
  await expect(page.getByRole("status")).toContainText("PIN 已保存");
  await page.reload();
  const gate = page.getByLabel("输入 PIN");
  await gate.fill("0000");
  await gate.press("Enter");
  await expect(gate).toHaveAccessibleDescription(/PIN 错误/);
  await expect(page.getByRole("option")).toHaveCount(0);
  await gate.fill("1234");
  await gate.press("Enter");
  await expect(page.getByRole("option", { name: /deploy checklist/ })).toBeVisible();
});

test("empty history, no matches, a filter, and a search failure are different states", async ({ page }) => {
  await openHistory(page, []);
  await expect(page.getByRole("status")).toContainText("还没有复制过内容");

  await openHistory(page, history());
  const search = page.getByRole("combobox", { name: "搜索剪贴板历史…" });
  await search.fill("没有这段");
  await expect(page.getByRole("status")).toContainText("没有匹配");
  await expect(page.getByText("还没有复制过内容")).toHaveCount(0);

  await page.getByRole("button", { name: "图片" }).click();
  await search.fill("");
  await expect(page.getByRole("status")).toContainText("这个筛选下没有内容");
  await page.getByRole("button", { name: "全部" }).click();
  await expect(page.getByRole("option", { name: /deploy checklist/ })).toBeVisible();

  await page.evaluate(() => {
    window.__movoE2E.failSearch = true;
  });
  await search.fill("预算");
  await expect(page.getByRole("alert")).toContainText("搜索失败");
  // Enter on a failed search must not arm a paste that fires on retry.
  await search.press("Enter");
  await page.evaluate(() => {
    window.__movoE2E.failSearch = false;
  });
  await page.getByRole("button", { name: "重试" }).click();
  await expect(page.getByRole("option", { name: /明天开会讨论预算/ })).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect.poll(() => pastes(page)).toEqual([]);
});

test("Enter in a snippet inserts a newline and does not paste", async ({ page }) => {
  await openHistory(page, history());
  await page.getByRole("button", { name: "新建片段" }).click();
  const box = page.getByRole("dialog", { name: "新建片段" }).getByRole("textbox", { name: "片段" });
  await box.fill("line one");
  await box.press("Enter");
  await expect(box).toHaveValue("line one\n");
  await expect.poll(() => pastes(page)).toEqual([]);
  await box.press("Control+Enter");
  await expect(page.getByRole("option", { name: /line one/ })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("option", { name: /line one/ })).toBeVisible();
});

test("keyboard moves the selection and Enter pastes that row", async ({ page }) => {
  await openHistory(page, history());
  const search = page.getByRole("combobox", { name: "搜索剪贴板历史…" });
  await expect(page.getByRole("option", { selected: true })).toContainText("deploy checklist");
  await search.press("ArrowDown");
  await expect(page.getByRole("option", { selected: true })).toContainText("favorite link");
  await search.press("Enter");
  await expect.poll(() => pastes(page)).toEqual(["fav"]);
});

test("Escape clears a search before it closes the window", async ({ page }) => {
  await openHistory(page, history());
  const search = page.getByRole("combobox", { name: "搜索剪贴板历史…" });
  await search.fill("没有这段");
  await expect(page.getByRole("status")).toContainText("没有匹配");
  await search.press("Escape");
  await expect(search).toHaveValue("");
  await expect(page.getByRole("option", { name: /deploy checklist/ })).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.__movoE2E.hides)).toBe(0);
  await search.press("Escape");
  await expect.poll(() => page.evaluate(() => window.__movoE2E.hides)).toBe(1);
});

test("the clear button empties the search and brings the list back", async ({ page }) => {
  await openHistory(page, history());
  const search = page.getByRole("combobox", { name: "搜索剪贴板历史…" });
  await search.fill("预算");
  await expect(page.getByRole("option", { name: /old note/ })).toHaveCount(0);
  await page.getByRole("button", { name: "清除搜索" }).click();
  await expect(search).toHaveValue("");
  await expect(search).toBeFocused();
  await expect(page.getByRole("option", { name: /old note/ })).toBeVisible();
});

test("copy puts the item on the clipboard without pasting or closing", async ({ page }) => {
  await openHistory(page, history());
  await page.getByRole("button", { name: /复制/ }).click();
  await expect.poll(() => page.evaluate(() => window.__movoE2E.copies.slice())).toEqual(["pin"]);
  await expect.poll(() => pastes(page)).toEqual([]);
  await expect(page.getByRole("status")).toContainText("已复制");
  await expect(page.getByRole("option", { name: /deploy checklist/ })).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.__movoE2E.hides)).toBe(0);
});

test("Ctrl+C copies the selected clip, unless the search text itself is selected", async ({ page }) => {
  await openHistory(page, history());
  const search = page.getByRole("combobox", { name: "搜索剪贴板历史…" });
  await search.press("Control+c");
  await expect.poll(() => page.evaluate(() => window.__movoE2E.copies.slice())).toEqual(["pin"]);
  await search.fill("预算");
  await expect(page.getByRole("option", { name: /明天开会讨论预算/ })).toBeVisible();
  await search.selectText();
  await search.press("Control+c");
  await expect.poll(() => page.evaluate(() => window.__movoE2E.copies.slice())).toEqual(["pin"]);
});

test("filters stay on one row and every filter remains reachable", async ({ page }) => {
  await openHistory(page, history());
  const toolbar = page.getByRole("toolbar", { name: "历史" });
  const all = page.getByRole("button", { name: "全部" });
  const toolbarBox = await toolbar.boundingBox();
  const allBox = await all.boundingBox();
  expect(toolbarBox && allBox && toolbarBox.height).toBeLessThan(allBox!.height + 18);
  await expect(page.getByRole("button", { name: "新建片段" })).toBeVisible();
  await page.getByRole("button", { name: "密码" }).click();
  await expect(page.getByRole("button", { name: "密码" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("status")).toContainText("这个筛选下没有内容");
});

test("narrow window keeps paste reachable and reduced motion removes transitions", async ({ page }) => {
  await openHistory(page, history());
  await page.setViewportSize({ width: 520, height: 700 });
  const paste = page.getByRole("button", { name: "粘贴" });
  await expect(paste).toBeVisible();
  await paste.click();
  await expect.poll(() => pastes(page)).toEqual(["pin"]);

  await page.emulateMedia({ reducedMotion: "reduce" });
  const duration = await page.locator(".list > .row").first().evaluate((el) => getComputedStyle(el).transitionDuration);
  expect(duration).toBe("0s");
});

async function readDb(page: Page) {
  return page.evaluate(() => JSON.parse(localStorage.getItem("movo-e2e-db") ?? "{}"));
}

async function openSettingsSection(page: Page, name: string) {
  await page.getByRole("button", { name: "设置" }).click();
  await page.getByRole("button", { name, exact: true }).click();
}

test("a snippet abbreviation is saved and a duplicate is explained next to the field", async ({ page }) => {
  await openHistory(page, history());
  await page.getByTestId("new-snippet").click();
  const dialog = page.getByRole("dialog", { name: "新建片段" });
  await dialog.getByRole("textbox", { name: "片段" }).fill("12 Main St");
  await dialog.getByRole("textbox", { name: "缩写" }).fill(";addr");
  await dialog.getByRole("button", { name: "保存" }).click();
  await expect(dialog).toHaveCount(0);
  await page.getByRole("option", { name: /12 Main St/ }).click();
  await expect(page.getByLabel("缩写 ;addr")).toBeVisible();

  // Another item can't take the same abbreviation; the dialog stays open to fix it.
  await page.getByRole("option", { name: /deploy checklist/ }).click();
  // Wait for the previous item's panel to finish fading out.
  await expect(page.getByTestId("set-group")).toHaveCount(1);
  await page.getByRole("button", { name: "分组和缩写" }).click();
  const meta = page.getByRole("dialog", { name: "分组和缩写" });
  const abbrev = meta.getByRole("textbox", { name: "缩写" });
  await abbrev.fill(";addr");
  await meta.getByRole("button", { name: "保存" }).click();
  await expect(abbrev).toHaveAccessibleDescription(/这个缩写已被其他条目使用/);
  await abbrev.fill(";deploy");
  await meta.getByRole("button", { name: "保存" }).click();
  await expect(meta).toHaveCount(0);
  await expect(page.getByLabel("缩写 ;deploy")).toBeVisible();
  const db = await readDb(page);
  expect(db.items.find((it: { id: string }) => it.id === "pin").abbrev).toBe(";deploy");
});

test("AI shows up once set up, skips sensitive items, and opens its result for editing", async ({ page }) => {
  await openHistory(page, [
    ...history(),
    item({ id: "secret", preview_text: "sk-live-123456", is_sensitive: true, secret_kind: "key" }),
  ]);
  await page.getByRole("option", { name: /middle note/ }).click();
  await expect(page.getByTestId("ai")).toHaveCount(0);

  await openSettingsSection(page, "AI");
  const url = page.getByRole("textbox", { name: "接口地址" });
  await url.fill("http://api.example.com/v1");
  await expect(url).toHaveAccessibleDescription(/请使用 https 地址/);
  await url.fill("https://api.example.com/v1");
  await page.getByRole("textbox", { name: "模型" }).fill("test-model");
  await page.getByRole("button", { name: "完成" }).click();
  expect((await readDb(page)).config).toMatchObject({ ai_base_url: "https://api.example.com/v1", ai_model: "test-model" });

  await page.getByRole("option", { name: /sk-live/ }).click();
  await expect(page.getByTestId("ai")).toHaveCount(0);

  await page.getByRole("option", { name: /middle note/ }).click();
  await page.evaluate(() => {
    window.__movoE2E.failNextAi = "HTTP 401: bad key";
  });
  await page.getByTestId("ai").click();
  const dialog = page.getByRole("dialog", { name: "AI 处理" });
  await dialog.getByRole("button", { name: "开始" }).click();
  await expect(dialog.getByRole("alert")).toContainText("AI 请求失败：HTTP 401: bad key");

  await page.evaluate(() => {
    window.__movoE2E.aiReply = "short summary";
  });
  await dialog.getByRole("button", { name: "翻译" }).click();
  await dialog.getByRole("button", { name: "开始" }).click();
  await expect(page.getByTestId("edit-text")).toHaveValue("short summary");
  const calls = await page.evaluate(() => window.__movoE2E.aiCalls);
  expect(calls[calls.length - 1]).toMatchObject({ id: "mid", action: "translate" });
});

test("a backup needs a folder and a password, and restores elsewhere with that password", async ({ page }) => {
  await openHistory(page, history());
  await openSettingsSection(page, "备份");
  await page.getByRole("button", { name: "立即备份" }).click();
  await expect(page.getByRole("status")).toContainText("请先选择备份文件夹");

  await page.evaluate(() => {
    window.__movoE2E.dialogResult = "D:/Backups";
  });
  await page.getByRole("button", { name: "选择…" }).click();
  await expect(page.getByText("D:/Backups")).toBeVisible();

  await page.getByRole("button", { name: "设置口令" }).click();
  const pw = page.getByRole("dialog").getByLabel("备份口令");
  await pw.fill("short");
  await page.getByRole("dialog").getByRole("button", { name: "保存" }).click();
  await expect(page.getByRole("dialog").getByRole("alert")).toContainText("至少 8 个字符");
  await pw.fill("long password");
  await page.getByRole("dialog").getByRole("button", { name: "保存" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByText("已设置")).toBeVisible();

  await page.getByRole("button", { name: "立即备份" }).click();
  await expect(page.getByRole("status").filter({ hasText: "已备份" })).toBeVisible();
  await expect(page.getByText(/上次备份/)).toBeVisible();

  // Another machine: empty history and no saved password.
  await page.evaluate(() => {
    const db = JSON.parse(localStorage.getItem("movo-e2e-db") ?? "{}");
    db.items = [];
    db.backupPassword = "";
    localStorage.setItem("movo-e2e-db", JSON.stringify(db));
  });
  await page.reload();
  await expect(page.getByRole("option")).toHaveCount(0);
  await openSettingsSection(page, "备份");
  await page.evaluate(() => {
    window.__movoE2E.dialogResult = "D:/Backups/movo-backup-1.movobak";
  });
  await page.getByRole("button", { name: "恢复…" }).click();
  const ask = page.getByRole("dialog", { name: "输入这个备份的口令" });
  await ask.getByLabel("备份口令").fill("wrong password");
  await ask.getByRole("button", { name: "恢复" }).click();
  await expect(ask.getByRole("alert")).toContainText("口令错误或文件已损坏");
  await ask.getByLabel("备份口令").fill("long password");
  await ask.getByRole("button", { name: "恢复" }).click();
  await expect(page.getByRole("status").filter({ hasText: "已恢复 6 条" })).toBeVisible();
  await page.getByRole("button", { name: "完成" }).click();
  await expect(page.getByRole("option", { name: /deploy checklist/ })).toBeVisible();
});

test("the text expander switch is offered on Windows and saved", async ({ page }) => {
  await openHistory(page, history());
  await page.getByRole("button", { name: "设置" }).click();
  await expect(page.getByRole("switch", { name: "文本扩展" })).toHaveCount(0);
  await page.evaluate(() => localStorage.setItem("movo-e2e-os", "windows"));
  await page.reload();
  await page.getByRole("button", { name: "设置" }).click();
  await page.getByRole("switch", { name: "文本扩展" }).click();
  await expect.poll(async () => (await readDb(page)).config.expander_enabled).toBe(true);
});

declare global {
  interface Window {
    __movoE2E: {
      pastes: string[];
      failNextPaste: boolean;
      pasteReturnsFalse: boolean;
      failSearch: boolean;
      pasteDelayMs: number;
      searchDelayMs: number;
      failNextHotkey: boolean;
      copies: string[];
      texts: string[];
      queued: string[];
      aiCalls: { id: string; action: string; prompt: string | null }[];
      aiReply: string | null;
      failNextAi: string | null;
      dialogResult: string | null;
      hides: number;
      hideOverlay: () => void;
      showOverlay: () => void;
    };
  }
}
