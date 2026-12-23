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
  html?: string;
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

test("hiding the window locks it at once, dialogs included", async ({ page }) => {
  await openHistory(page, history());
  // Without a PIN, hiding leaves the list as it was.
  await page.evaluate(() => window.__movoE2E.hideOverlay());
  await expect(page.getByRole("option", { name: /middle note/ })).toBeVisible();
  await page.evaluate(() => window.__movoE2E.showOverlay());

  await page.evaluate(() => {
    const db = JSON.parse(localStorage.getItem("movo-e2e-db")!);
    localStorage.setItem("movo-e2e-db", JSON.stringify({ ...db, pin: "1234" }));
  });
  await page.reload();
  const gate = page.getByLabel("输入 PIN");
  await gate.fill("1234");
  await gate.press("Enter");
  await page.getByRole("option", { name: /middle note/ }).click();
  await page.getByTestId("edit").click();
  await expect(page.getByTestId("edit-text")).toHaveValue("middle note");

  // Locked while still hidden, before any summon.
  await page.evaluate(() => window.__movoE2E.hideOverlay());
  await expect(gate).toBeVisible();
  await expect(page.getByTestId("edit-text")).toHaveCount(0);
  await expect(page.getByRole("option")).toHaveCount(0);
  await page.evaluate(() => window.__movoE2E.showOverlay());
  await expect(gate).toBeFocused();
  await gate.fill("1234");
  await gate.press("Enter");
  await expect(page.locator('[id^="clip-"]').first()).toBeAttached();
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
  await page.getByRole("button", { name: "敏感" }).click();
  await expect(page.getByRole("button", { name: "敏感" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("status")).toContainText("这个筛选下没有内容");
  // The detail side has nothing to point at while the list is empty.
  await expect(page.locator(".detailEmpty")).toHaveText("");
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
    item({ id: "secret", preview_text: "sk-live-1234567890abcdef", is_sensitive: true, secret_kind: "key" }),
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

test("the source filter shows each app's icon, or its first letter when there is none", async ({ page }) => {
  await openHistory(page, [
    ...history(),
    item({ id: "web", preview_text: "from the browser", source_app: "chrome.exe" }),
    item({ id: "snip", preview_text: "standup notes", source_app: "snippet", label: "work" }),
  ]);
  await page.getByTestId("source-filter").getByRole("combobox").click();
  const menu = page.locator('[role="listbox"][data-state="open"]');
  await expect(menu.getByRole("option", { name: "Code" }).getByTestId("source-icon")).toBeVisible();
  await expect(menu.getByRole("option", { name: "chrome" }).locator(".appLetter")).toHaveText("C");
  await expect(menu.getByRole("option", { name: "work" })).toBeVisible();
  await menu.getByRole("option", { name: "Code" }).click();
  await expect(page.getByTestId("source-filter").getByRole("combobox").getByTestId("source-icon")).toBeVisible();
  await expect(page.getByRole("option", { name: /from the browser/ })).toHaveCount(0);
});

test("AI providers fill in the address, and models come from the provider once a key is saved", async ({ page }) => {
  await openHistory(page, history());
  await page.evaluate(() => {
    window.__movoE2E.aiModels["https://api.deepseek.com"] = ["deepseek-flash", "deepseek-v4-pro"];
  });
  await openSettingsSection(page, "AI");
  const deepseek = page.getByTestId("ai-provider-deepseek");
  await deepseek.click();
  await expect(deepseek).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("textbox", { name: "接口地址" })).toHaveValue("https://api.deepseek.com");
  await expect.poll(async () => (await readDb(page)).config.ai_base_url).toBe("https://api.deepseek.com");

  // No key yet: the model is typed.
  await expect(page.getByRole("textbox", { name: "模型" })).toBeVisible();
  await page.getByTestId("ai-key").fill("sk-test");
  await page.getByRole("button", { name: "保存", exact: true }).click();

  const picker = page.getByRole("combobox", { name: "模型" });
  await picker.click();
  await page.getByRole("listbox", { name: "模型" }).getByRole("option", { name: "deepseek-flash" }).click();
  await expect.poll(async () => (await readDb(page)).config.ai_model).toBe("deepseek-flash");

  // A provider whose list can't be loaded falls back to typing, and says why.
  await page.getByTestId("ai-provider-ollama").click();
  await expect(page.getByTestId("ai-models-error")).toContainText("没能获取模型列表");
  await expect(page.getByRole("textbox", { name: "模型" })).toHaveValue("");

  await page.getByTestId("ai-provider-custom").click();
  await expect(page.getByTestId("ai-provider-custom")).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("textbox", { name: "接口地址" })).toBeFocused();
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
      pinDelayMs: number;
      failNextHotkey: boolean;
      copies: string[];
      texts: string[];
      queued: string[];
      openedPaths: string[];
      appIcons: Record<string, string>;
      aiModels: Record<string, string[]>;
      aiModelDelays: Record<string, number>;
      aiModelCalls: { url: string; key: string | null }[];
      failNextConfig: boolean;
      searches: { query: string; limit: number }[];
      iconFound: (app: string, url: string) => void;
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

test("secrets stay masked on screen until revealed, and paste still sends the real value", async ({ page }) => {
  const key = "sk-live-51Hf8aKJ2kLm9QpR7sT4uV6wX8yZ0aB2cD4eF6gH";
  await openHistory(page, [...history(), item({ id: "secret", preview_text: key, is_sensitive: true, secret_kind: "key" })]);
  const row = page.getByRole("option", { name: /sk-live-••••••F6gH/ });
  await expect(row).toBeVisible();
  await expect(page.getByText(key)).toHaveCount(0);
  await row.click();
  // The previous selection fades out alongside, so look for text, not the panel.
  await expect(page.locator(".detailBody .maskedText")).toHaveText("sk-live-••••••F6gH");
  await page.getByTestId("reveal").click();
  await expect(page.locator(".detailBody", { hasText: key })).toBeVisible();
  await page.getByTestId("paste").click();
  await expect.poll(() => pastes(page)).toEqual(["secret"]);
});

test("a revealed secret is masked again once the window has been hidden", async ({ page }) => {
  const key = "sk-live-51Hf8aKJ2kLm9QpR7sT4uV6wX8yZ0aB2cD4eF6gH";
  await openHistory(page, [item({ id: "secret", preview_text: key, is_sensitive: true, secret_kind: "key" })]);
  await page.getByTestId("reveal").click();
  await expect(page.locator(".detailBody")).toHaveText(key);
  await page.evaluate(() => window.__movoE2E.hideOverlay());
  await expect(page.getByText(key)).toHaveCount(0);
  await page.evaluate(() => window.__movoE2E.showOverlay());
  await expect(page.locator(".detailBody .maskedText")).toBeVisible();
  await expect(page.getByText(key)).toHaveCount(0);
});

test("an app's icon replaces its letter once the backend finds it", async ({ page }) => {
  await openHistory(page, [...history(), item({ id: "web", preview_text: "from the browser", source_app: "chrome.exe" })]);
  await page.getByTestId("source-filter").getByRole("combobox").click();
  const chrome = page.locator('[role="listbox"][data-state="open"]').getByRole("option", { name: "chrome" });
  await expect(chrome.locator(".appLetter")).toBeVisible();
  await page.evaluate(() => window.__movoE2E.iconFound("chrome.exe", window.__movoE2E.appIcons["Code.exe"]));
  await expect(chrome.getByTestId("source-icon")).toBeVisible();
});

test("a filter with few matches is answered by one page, even from a long history", async ({ page }) => {
  const now = Date.now();
  const many = Array.from({ length: 900 }, (_, i) =>
    item({ id: `n${i}`, preview_text: `entry ${i}`, updated_at: now - i * 1000 }),
  );
  many.push(item({ id: "file", kind: "files", preview_text: "C:\\docs\\oldest.pdf", source_app: "explorer.exe", updated_at: now - 9_000_000 }));
  await page.addInitScript((db) => {
    localStorage.setItem("movo-e2e-db", db);
    localStorage.setItem("movo-lang", "zh");
  }, JSON.stringify({ items: many, config: { hotkey: null, excluded_apps: [], max_items: null, retention_days: null } }));
  await page.goto("/");
  await expect(page.getByRole("option")).toHaveCount(200);
  await page.evaluate(() => {
    window.__movoE2E.searches = [];
  });
  await page.getByRole("button", { name: "文件", exact: true }).click();
  await expect(page.getByRole("option")).toHaveText([/oldest\.pdf/]);
  // Give a runaway loop time to show itself.
  await page.waitForTimeout(500);
  expect(await page.evaluate(() => window.__movoE2E.searches.map((s) => s.limit))).toEqual([200]);
  // An app whose only item is past the first page is still offered.
  await page.getByTestId("source-filter").getByRole("combobox").click();
  await expect(page.locator('[role="listbox"][data-state="open"]').getByRole("option", { name: "explorer" })).toBeVisible();
});

const DEEPSEEK = "https://api.deepseek.com";
const OPENROUTER = "https://openrouter.ai/api/v1";

async function saveAiKey(page: Page, key: string) {
  await page.getByTestId("ai-key").fill(key);
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect(page.getByTestId("ai-key")).toHaveValue("");
}

test("an API key is only used for the provider it was saved for", async ({ page }) => {
  await openHistory(page, history());
  await openSettingsSection(page, "AI");
  await page.getByTestId("ai-provider-openai").click();
  await saveAiKey(page, "sk-openai");
  await expect(page.getByText("已保存", { exact: true })).toBeVisible();

  // A key still being typed does not follow to the next provider either.
  await page.getByTestId("ai-key").fill("half-typed");
  await page.getByTestId("ai-provider-deepseek").click();
  await expect(page.getByTestId("ai-key")).toHaveValue("");
  await expect(page.getByText("已保存", { exact: true })).toHaveCount(0);
  await page.getByTestId("ai-provider-openai").click();
  await expect(page.getByText("已保存", { exact: true })).toBeVisible();
  const calls = await page.evaluate(() => window.__movoE2E.aiModelCalls);
  expect(new Set(calls.map((c) => c.url))).toEqual(new Set(["https://api.openai.com/v1"]));
});

test("a slow model list never replaces the current provider's", async ({ page }) => {
  await openHistory(page, history());
  await page.evaluate(
    ([slow, fast]) => {
      window.__movoE2E.aiModels[slow] = ["router-model"];
      window.__movoE2E.aiModels[fast] = ["deepseek-flash"];
    },
    [OPENROUTER, DEEPSEEK],
  );
  await openSettingsSection(page, "AI");
  await page.getByTestId("ai-provider-deepseek").click();
  await saveAiKey(page, "sk-deepseek");
  await page.getByTestId("ai-provider-openrouter").click();
  await saveAiKey(page, "sk-router");
  await expect(page.getByRole("combobox", { name: "模型" })).toBeVisible();
  await page.getByTestId("ai-provider-deepseek").click();
  await expect(page.getByRole("combobox", { name: "模型" })).toBeVisible();
  await page.evaluate((slow) => {
    window.__movoE2E.aiModelDelays[slow] = 600;
    window.__movoE2E.aiModelCalls = [];
  }, OPENROUTER);

  await page.getByTestId("ai-provider-openrouter").click();
  await expect.poll(() => page.evaluate(() => window.__movoE2E.aiModelCalls.length)).toBe(1);
  await page.getByTestId("ai-provider-deepseek").click();
  await page.waitForTimeout(900);
  await page.getByRole("combobox", { name: "模型" }).click();
  await expect(page.getByRole("listbox", { name: "模型" }).getByRole("option")).toHaveText(["deepseek-flash"]);
});

test("a corrected key reloads the models, and typing a model survives the list arriving", async ({ page }) => {
  await openHistory(page, history());
  await openSettingsSection(page, "AI");
  await page.getByTestId("ai-provider-deepseek").click();
  await saveAiKey(page, "sk-typo");
  await expect(page.getByTestId("ai-models-error")).toBeVisible();

  await page.evaluate((url) => {
    window.__movoE2E.aiModels[url] = ["deepseek-flash"];
    window.__movoE2E.aiModelDelays[url] = 500;
  }, DEEPSEEK);
  await saveAiKey(page, "sk-right");
  await expect(page.getByTestId("ai-models-error")).toHaveCount(0);
  const field = page.getByTestId("ai-model");
  await field.pressSequentially("my-");
  await page.waitForTimeout(800);
  await expect(field).toBeFocused();
  await field.pressSequentially("model");
  await field.press("Tab");
  await expect.poll(async () => (await readDb(page)).config.ai_model).toBe("my-model");
  await expect(page.getByRole("combobox", { name: "模型" })).toHaveValue("my-model");
});

test("the model picker takes unlisted names, and Escape or Tab closes only its menu", async ({ page }) => {
  await openHistory(page, history());
  await page.evaluate((url) => {
    window.__movoE2E.aiModels[url] = ["deepseek-flash", "deepseek-v4-pro"];
  }, DEEPSEEK);
  await openSettingsSection(page, "AI");
  await page.getByTestId("ai-provider-deepseek").click();
  await saveAiKey(page, "sk-test");
  const picker = page.getByRole("combobox", { name: "模型" });
  const menu = page.getByRole("listbox", { name: "模型" });
  await picker.click();
  await expect(menu).toBeVisible();
  await picker.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(page.getByTestId("ai-provider-deepseek")).toBeVisible();

  await picker.fill("ep-2026-custom");
  await expect(menu.getByRole("option")).toHaveText(["使用“ep-2026-custom”"]);
  await picker.press("Enter");
  await expect.poll(async () => (await readDb(page)).config.ai_model).toBe("ep-2026-custom");

  await picker.press("ArrowDown");
  await expect(menu).toBeVisible();
  await picker.press("Tab"); // the clear button, still part of the picker
  await page.keyboard.press("Tab");
  await expect(menu).toHaveCount(0);
});

test("a provider that could not be saved keeps the old provider's models", async ({ page }) => {
  await openHistory(page, history());
  await page.evaluate((url) => {
    window.__movoE2E.aiModels[url] = ["deepseek-flash"];
    window.__movoE2E.aiModels["http://localhost:11434/v1"] = ["llama"];
  }, DEEPSEEK);
  await openSettingsSection(page, "AI");
  await page.getByTestId("ai-provider-deepseek").click();
  await saveAiKey(page, "sk-test");
  await expect(page.getByRole("combobox", { name: "模型" })).toBeVisible();
  await page.evaluate(() => {
    window.__movoE2E.failNextConfig = true;
  });
  await page.getByTestId("ai-provider-ollama").click();
  await expect(page.getByTestId("ai-provider-deepseek")).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("combobox", { name: "模型" }).click();
  await expect(page.getByRole("listbox", { name: "模型" }).getByRole("option")).toHaveText(["deepseek-flash"]);
});

test("favorites toggle combines with the type filters", async ({ page }) => {
  const now = Date.now();
  await openHistory(page, [
    item({ id: "fav-link", kind: "url", preview_text: "https://fav.example", is_favorite: true, updated_at: now - 1000 }),
    item({ id: "link", kind: "url", preview_text: "https://plain.example", updated_at: now - 2000 }),
    item({ id: "fav-text", preview_text: "favorite note", is_favorite: true, updated_at: now - 3000 }),
  ]);
  await page.getByTestId("favorites-only").click();
  await expect(page.getByTestId("favorites-only")).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("option")).toHaveCount(2);
  await page.getByRole("button", { name: "链接", exact: true }).click();
  await expect(page.getByRole("option")).toHaveText([/fav\.example/]);
});

test("hovering a row does not move the selection", async ({ page }) => {
  await openHistory(page, history());
  const first = page.getByRole("option").first();
  await expect(first).toHaveAttribute("data-cursor", "true");
  await page.getByRole("option").nth(2).hover();
  await expect(first).toHaveAttribute("data-cursor", "true");
  await expect(page.getByRole("option").nth(2)).toHaveAttribute("data-cursor", "false");
});

test("long histories load the next page at the end of the list; rows past 9 carry no number", async ({ page }) => {
  const now = Date.now();
  const many = Array.from({ length: 230 }, (_, i) =>
    item({ id: `n${i}`, preview_text: `entry ${i}`, created_at: now - i * 1000, updated_at: now - i * 1000 }),
  );
  // Too many rows for the URL seed: write the store before the app loads.
  await page.addInitScript((db) => {
    localStorage.setItem("movo-e2e-db", db);
    localStorage.setItem("movo-lang", "zh");
  }, JSON.stringify({ items: many, config: { hotkey: null, excluded_apps: [], max_items: null, retention_days: null } }));
  await page.goto("/");
  await expect(page.getByRole("option")).toHaveCount(200);
  await expect(page.locator(".idx").nth(8)).toHaveText("9");
  await expect(page.locator(".idx").nth(9)).toHaveText("");
  await page.getByRole("option").nth(199).scrollIntoViewIfNeeded();
  await expect(page.getByRole("option")).toHaveCount(230);
});

test("a next page that fails to load keeps the rows already shown and can be retried", async ({ page }) => {
  const now = Date.now();
  const many = Array.from({ length: 230 }, (_, i) =>
    item({ id: `n${i}`, preview_text: `entry ${i}`, created_at: now - i * 1000, updated_at: now - i * 1000 }),
  );
  await page.addInitScript((db) => {
    localStorage.setItem("movo-e2e-db", db);
    localStorage.setItem("movo-lang", "zh");
  }, JSON.stringify({ items: many, config: { hotkey: null, excluded_apps: [], max_items: null, retention_days: null } }));
  await page.goto("/");
  await expect(page.getByRole("option")).toHaveCount(200);
  await page.evaluate(() => {
    window.__movoE2E.failSearch = true;
  });
  await page.getByRole("option").nth(199).scrollIntoViewIfNeeded();
  await expect(page.getByRole("alert")).toContainText("没能加载更多");
  await expect(page.getByRole("option")).toHaveCount(200);

  await page.evaluate(() => {
    window.__movoE2E.failSearch = false;
  });
  await page.getByRole("button", { name: "重试" }).click();
  await expect(page.getByRole("option")).toHaveCount(230);
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("times read as words in the UI language", async ({ page }) => {
  const now = Date.now();
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  yesterday.setHours(12, 0, 0, 0);
  await openHistory(page, [
    item({ id: "now", preview_text: "just now", updated_at: now }),
    item({ id: "min", preview_text: "minutes", updated_at: now - 5 * 60_000 }),
    item({ id: "yday", preview_text: "yesterday", updated_at: yesterday.getTime() }),
  ]);
  await expect(page.locator(".list .meta")).toHaveText(["刚刚", "5 分钟前", "12:00"]);
  // Search results have no day headings, so the row says the day itself.
  await page.getByTestId("search").fill("yesterday");
  await expect(page.locator(".list .meta")).toHaveText(["昨天"]);
});

test("narrow window stacks the detail under the list and keeps settings labels readable", async ({ page }) => {
  await openHistory(page, history());
  await page.setViewportSize({ width: 520, height: 640 });
  const list = await page.getByRole("listbox").boundingBox();
  const detail = await page.locator(".historyDetail").boundingBox();
  expect(detail!.y).toBeGreaterThanOrEqual(list!.y + list!.height - 1);
  expect(detail!.width).toBeGreaterThan(480);

  await page.getByRole("button", { name: "设置" }).click();
  const label = page.locator(".lbl", { hasText: "全局热键" });
  expect((await label.boundingBox())!.width).toBeGreaterThan(120);
  await expect(page.getByTestId("nav-history")).toHaveAccessibleName("历史");
});

test("the clear button sits centred in the search box", async ({ page }) => {
  await openHistory(page, history());
  await page.getByTestId("search").fill("note");
  const input = (await page.getByTestId("search").boundingBox())!;
  const clear = (await page.getByRole("button", { name: "清除搜索" }).boundingBox())!;
  expect(Math.abs(clear.y + clear.height / 2 - (input.y + input.height / 2))).toBeLessThan(2);
});

test("code reads in a monospace block and JSON opens formatted", async ({ page }) => {
  const now = Date.now();
  await openHistory(page, [
    item({ id: "code", preview_text: "const a = 1;\nif (a) {\n  run();\n}", updated_at: now - 1000 }),
    item({ id: "json", preview_text: '{"name":"movo","n":1}', updated_at: now - 2000 }),
    item({ id: "prose", preview_text: "Thanks!\n\nBest,\nAlex", updated_at: now - 3000 }),
    item({ id: "if", preview_text: "If you are free tomorrow, call me.\nfor example at noon", updated_at: now - 4000 }),
    item({ id: "py", preview_text: "import os\nfor f in os.listdir():\n    print(f)", updated_at: now - 5000 }),
  ]);
  await page.getByRole("option", { name: /const a/ }).click();
  await expect(page.locator(".detailBody .codeBlock")).toContainText("if (a) {");
  await page.getByRole("option", { name: /movo/ }).click();
  await expect(page.locator(".detailBody .codeBlock", { hasText: '"name": "movo"' })).toBeVisible();
  await page.getByTestId("format-json").click();
  await expect(page.locator(".detailBody .codeBlock", { hasText: '{"name":"movo","n":1}' })).toBeVisible();
  await page.getByRole("option", { name: /Thanks/ }).click();
  await expect(page.locator(".detail .detailBody", { hasText: "Thanks!" }).locator(".codeBlock")).toHaveCount(0);
  await page.getByRole("option", { name: /If you are free/ }).click();
  await expect(page.locator(".detail .detailBody", { hasText: "If you are free" })).toBeVisible();
  await expect(page.locator(".detail .detailBody", { hasText: "If you are free" }).locator(".codeBlock")).toHaveCount(0);
  await page.getByRole("option", { name: /import os/ }).click();
  await expect(page.locator(".detailBody .codeBlock", { hasText: "import os" })).toBeVisible();
});

test("search words are marked in the rows and the detail", async ({ page }) => {
  await openHistory(page, history());
  await page.getByTestId("search").fill("middle");
  await expect(page.getByRole("option")).toHaveCount(1);
  await expect(page.getByRole("option").locator("mark")).toHaveText("middle");
  await expect(page.locator(".detail .detailBody mark")).toHaveText("middle");
});

test("the plain list is split into pinned, favorites and days", async ({ page }) => {
  const now = Date.now();
  const lastWeek = now - 5 * 86_400_000;
  await openHistory(page, [
    item({ id: "p", preview_text: "pinned one", is_pinned: true, updated_at: lastWeek }),
    item({ id: "f", preview_text: "favorite one", is_favorite: true, updated_at: lastWeek }),
    item({ id: "t", preview_text: "today one", updated_at: now }),
    item({ id: "e", preview_text: "old one", updated_at: lastWeek }),
  ]);
  await expect(page.locator(".listSection")).toHaveText(["置顶", "收藏", "今天", "更早"]);
  // Headings are not options: numbers and keyboard moves skip them.
  await expect(page.getByRole("option")).toHaveCount(4);
  await page.getByTestId("search").fill("one");
  await expect(page.locator(".listSection")).toHaveCount(0);
});

test("copied files can be opened or shown in their folder", async ({ page }) => {
  await openHistory(page, [
    item({ id: "files", kind: "files", preview_text: "a.pdf, gone.txt", plain_text: "C:\\docs\\a.pdf\nC:\\missing\\gone.txt" }),
  ]);
  await expect(page.locator(".fileName")).toHaveText(["a.pdf", "gone.txt"]);
  await page.getByTestId("open-file").first().click();
  await page.getByTestId("reveal-file").first().click();
  await expect
    .poll(() => page.evaluate(() => window.__movoE2E.openedPaths))
    .toEqual(["open:C:\\docs\\a.pdf", "reveal:C:\\docs\\a.pdf"]);
  await page.getByTestId("open-file").nth(1).click();
  await expect(page.getByRole("status").filter({ hasText: "找不到这个文件" })).toBeVisible();
});

test("? opens the full shortcut list unless it is part of a search", async ({ page }) => {
  await openHistory(page, history());
  await page.getByTestId("search").press("?");
  const dialog = page.getByRole("dialog", { name: "快捷键" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText("连续多选")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(page.getByTestId("search")).toHaveValue("");

  await page.getByTestId("search").fill("what");
  await page.getByTestId("search").press("?");
  await expect(page.getByTestId("search")).toHaveValue("what?");
  await expect(dialog).toHaveCount(0);

  await page.getByTestId("open-shortcuts").click();
  await expect(dialog).toBeVisible();
});

test("with several rows selected, the keys act on all of them", async ({ page }) => {
  await openHistory(page, history());
  const search = page.getByTestId("search");
  await search.press("Shift+ArrowDown");
  await expect(page.getByTestId("multi-panel")).toBeVisible();
  await expect(page.getByTestId("hint-esc")).toContainText("取消选择");

  await search.press("Control+c");
  await expect.poll(() => page.evaluate(() => window.__movoE2E.texts.length)).toBe(1);
  await search.press("Control+Delete");
  const confirm = page.getByRole("dialog");
  await expect(confirm).toContainText("2");
  await confirm.getByRole("button", { name: "取消" }).click();
  await expect(confirm).toHaveCount(0);

  await search.focus();
  await search.press("Enter");
  await expect.poll(() => page.evaluate(() => window.__movoE2E.queued.length)).toBe(2);
  expect(await pastes(page)).toEqual([]);
});

test("deleting twice in a row takes two neighbours, and undo brings the last one back", async ({ page }) => {
  const now = Date.now();
  await openHistory(page, ["one", "two", "three"].map((id, i) => item({ id, preview_text: id, updated_at: now - i * 1000 })));
  const search = page.getByTestId("search");
  await search.press("Control+Delete");
  await search.press("Control+Delete");
  await expect(page.getByRole("option")).toHaveCount(1);
  await expect(page.getByRole("option", { selected: true })).toContainText("three");
  await page.getByRole("button", { name: "撤销" }).click();
  await expect(page.getByRole("option", { name: /two/ })).toBeVisible();
  await expect(page.locator("[data-leaving]")).toHaveCount(0);
});

test("an empty filter offers a way back to everything", async ({ page }) => {
  await openHistory(page, history());
  const all = await page.getByRole("option").count();
  await page.getByRole("button", { name: "图片" }).click();
  await page.getByTestId("favorites-only").click();
  await page.getByTestId("clear-filters").click();
  await expect(page.getByRole("option")).toHaveCount(all);
  await expect(page.getByTestId("favorites-only")).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByTestId("search")).toBeFocused();
});

test("the detail actions fit on one line at the default and the narrowest size", async ({ page }) => {
  await openHistory(page, [item({ id: "rich", preview_text: "rich", has_html: true })]);
  for (const width of [1040, 520]) {
    await page.setViewportSize({ width, height: 700 });
    const tops = await page.locator(".detailActions > button").evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().top)));
    expect(tops.length).toBeGreaterThan(3);
    expect(new Set(tops).size).toBe(1);
  }
});

test("a wrong PIN clears the field and keeps it focused", async ({ page }) => {
  await openHistory(page, history());
  await page.evaluate(() => {
    const db = JSON.parse(localStorage.getItem("movo-e2e-db")!);
    localStorage.setItem("movo-e2e-db", JSON.stringify({ ...db, pin: "1234" }));
  });
  await page.reload();
  const pin = page.getByTestId("pin-input");
  await pin.fill("9999");
  await page.getByRole("button", { name: "解锁" }).click();
  await expect(pin).toHaveAccessibleDescription(/PIN 错误/);
  await expect(pin).toHaveValue("");
  await expect(pin).toBeFocused();
});

test("a slow PIN check never shows history to the next summon", async ({ page }) => {
  await openHistory(page, history());
  await page.evaluate(() => {
    const db = JSON.parse(localStorage.getItem("movo-e2e-db")!);
    localStorage.setItem("movo-e2e-db", JSON.stringify({ ...db, pin: "1234" }));
  });
  await page.reload();
  const gate = page.getByLabel("输入 PIN");
  await gate.fill("1234");
  await gate.press("Enter");
  await expect(page.getByTestId("search")).toBeVisible();

  // From here on, note any moment the history is on the page while it should be locked.
  const watchLeaks = () =>
    page.evaluate(() => {
      const w = window as unknown as { leaks: number };
      w.leaks = 0;
      new MutationObserver(() => {
        if (document.querySelector('[data-testid="search"]')) w.leaks += 1;
      }).observe(document.body, { childList: true, subtree: true });
    });
  const leaks = () => page.evaluate(() => (window as unknown as { leaks: number }).leaks);

  // Hidden and reopened before the backend answers: locked right away.
  await page.evaluate(() => {
    window.__movoE2E.pinDelayMs = 300;
    window.__movoE2E.hideOverlay();
    window.__movoE2E.showOverlay();
  });
  await expect(gate).toBeVisible({ timeout: 200 });
  await watchLeaks();

  // A right PIN still being checked when the window hides does not unlock the next summon.
  await gate.fill("1234");
  await gate.press("Enter");
  await page.evaluate(() => {
    window.__movoE2E.hideOverlay();
    window.__movoE2E.showOverlay();
  });
  await page.waitForTimeout(2000);
  expect(await leaks()).toBe(0);
  await expect(gate).toBeVisible();
});

test("the shortcut list does not stay open for the next summon", async ({ page }) => {
  await openHistory(page, history());
  await page.getByTestId("open-shortcuts").click();
  const dialog = page.getByRole("dialog", { name: "快捷键" });
  await expect(dialog).toBeVisible();
  await page.evaluate(() => {
    window.__movoE2E.hideOverlay();
    window.__movoE2E.showOverlay();
  });
  await expect(dialog).toHaveCount(0);
});

test("a group name or app name finds items, text matches first", async ({ page }) => {
  const now = Date.now();
  await openHistory(page, [
    item({ id: "app", preview_text: "from the editor", source_app: "Code.exe", updated_at: now }),
    item({ id: "text", preview_text: "code review", source_app: "chrome.exe", updated_at: now - 60_000 }),
    item({ id: "group", preview_text: "12 Main St", source_app: "snippet", label: "客户地址", updated_at: now - 90_000 }),
  ]);
  const rows = page.getByRole("option");
  await page.getByTestId("search").fill("code");
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText("code review");
  // The detail shows why a row without the word is there.
  await rows.nth(1).click();
  await expect(page.locator(".detailFacts mark")).toHaveText("Code");

  await page.getByTestId("search").fill("客户");
  await expect(rows).toHaveCount(1);
  await expect(rows.locator(".rowLabel mark")).toHaveText("客户");
});

test("the date filter narrows the list, combines with a search, and can be cleared", async ({ page }) => {
  const at = (days: number) => {
    const d = new Date();
    d.setDate(d.getDate() - days);
    return d.getTime();
  };
  await openHistory(page, [
    item({ id: "d0", preview_text: "note today", updated_at: at(0) }),
    item({ id: "d6", preview_text: "note six days", updated_at: at(6) }),
    item({ id: "d8", preview_text: "note eight days", updated_at: at(8) }),
    item({ id: "d40", preview_text: "note forty days", updated_at: at(40) }),
  ]);
  const rows = page.getByRole("option", { name: /note/ });
  const date = page.getByRole("combobox", { name: "时间" });
  const choose = async (name: string) => {
    await date.click();
    await page.getByRole("option", { name, exact: true }).click();
  };
  await expect(rows).toHaveCount(4);
  await choose("近 7 天");
  await expect(rows).toHaveCount(2);
  await expect(date).toContainText("近 7 天");
  await choose("近 30 天");
  await expect(rows).toHaveCount(3);
  await page.getByTestId("search").fill("eight");
  await expect(rows).toHaveCount(1);
  await choose("今天");
  await expect(rows).toHaveCount(0);
  await page.getByTestId("clear-filters").click();
  await expect(rows).toHaveCount(1);
  // The next summon starts without it.
  await choose("今天");
  await page.evaluate(() => {
    window.__movoE2E.hideOverlay();
    window.__movoE2E.showOverlay();
  });
  await expect(rows).toHaveCount(4);
});

test("keys pressed in an open filter menu stay in the menu", async ({ page }) => {
  await openHistory(page, [
    item({ id: "k0", preview_text: "note one" }),
    item({ id: "k1", preview_text: "note two", updated_at: Date.now() - 1000, source_app: "chrome.exe" }),
  ]);
  const hides = () => page.evaluate(() => window.__movoE2E.hides);
  const cursor = page.getByTestId("search");
  const before = await cursor.getAttribute("aria-activedescendant");
  const menu = page.locator('[role="listbox"][data-state="open"]');
  const date = page.getByRole("combobox", { name: "时间" });

  await date.focus();
  await page.keyboard.press("Enter");
  await expect(menu.getByRole("option").first()).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(menu.getByRole("option", { name: "今天", exact: true })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(menu).toHaveCount(0);
  await expect(date).toContainText("今天");
  await expect(cursor).toHaveAttribute("aria-activedescendant", before!);

  for (const box of [date, page.getByTestId("source-filter").getByRole("combobox")]) {
    await box.focus();
    await page.keyboard.press("Enter");
    await expect(menu).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
  }
  expect(await pastes(page)).toEqual([]);
  expect(await hides()).toBe(0);
});

test("the edit dialog changes text, undoes step by step, and pastes the result", async ({ page }) => {
  await openHistory(page, [item({ id: "wrapped", preview_text: "  hello wide \nworld  " })]);
  await page.getByTestId("edit").click();
  const text = page.getByTestId("edit-text");
  const tools = page.getByRole("group", { name: "转换文本" });
  const undo = tools.getByRole("button", { name: "撤销" });
  await expect(undo).toBeDisabled();
  await expect(tools.getByRole("button", { name: "Markdown" })).toHaveCount(0);

  await tools.getByRole("button", { name: "合并行" }).click();
  await expect(text).toHaveValue("hello wide world");
  await tools.getByRole("button", { name: "首字母大写" }).click();
  await expect(text).toHaveValue("Hello Wide World");
  // A change with no effect is not a step to undo.
  await tools.getByRole("button", { name: "去空格" }).click();
  await page.keyboard.press("Control+z");
  await expect(text).toHaveValue("hello wide world");

  // Typing after a change is undone first, then the change.
  await tools.getByRole("button", { name: "大写", exact: true }).click();
  await text.press("End");
  await text.pressSequentially("!");
  await expect(text).toHaveValue("HELLO WIDE WORLD!");
  await text.press("Control+z");
  await expect(text).toHaveValue("HELLO WIDE WORLD");
  await text.press("Control+z");
  await expect(text).toHaveValue("hello wide world");
  await undo.click();
  await expect(text).toHaveValue("  hello wide \nworld  ");
  await expect(undo).toBeDisabled();
  await expect(text).toBeFocused();

  // Ctrl+Enter pastes from a button too, once.
  await tools.getByRole("button", { name: "大写", exact: true }).click();
  await page.keyboard.press("Control+Enter");
  await expect(text).toHaveCount(0);
  expect(await page.evaluate(() => window.__movoE2E.texts)).toEqual(["  HELLO WIDE \nWORLD  "]);
  // The stored item is untouched, and the next opening starts clean.
  await page.getByTestId("edit").click();
  await expect(text).toHaveValue("  hello wide \nworld  ");
  await expect(undo).toBeDisabled();
});

test("Markdown is offered for rich text only, and says so when there is nothing to convert", async ({ page }) => {
  const now = Date.now();
  await openHistory(page, [
    item({ id: "rich", preview_text: "Title bold", has_html: true, html: "<h2>Title</h2><p>a <b>bold</b> word</p>", updated_at: now }),
    item({ id: "blank", preview_text: "picture", has_html: true, html: "<img src='data:image/png;base64,AAAA'>", updated_at: now - 1000 }),
  ]);
  const text = page.getByTestId("edit-text");
  const markdown = page.getByRole("button", { name: "Markdown" });
  await page.getByTestId("edit").click();
  await markdown.click();
  await expect(text).toHaveValue("## Title\n\na **bold** word");
  await page.keyboard.press("Control+z");
  await expect(text).toHaveValue("Title bold");
  await page.keyboard.press("Escape");
  await expect(text).toHaveCount(0);

  await page.getByRole("option", { name: /picture/ }).click();
  await page.getByTestId("edit").click();
  await markdown.click();
  await expect(page.getByText("没能把这一项的格式转成 Markdown。").first()).toBeVisible();
  await expect(text).toHaveValue("picture");
});
