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
    const input = document.querySelector("input.search");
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
  await page.getByRole("button", { name: "历史" }).click();
  const row = page.locator(".set-row", { hasText: "清空历史（保留收藏和置顶）" });
  await row.getByRole("button", { name: "清空" }).click();
  await row.getByRole("button", { name: "再点一次确认" }).click();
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
  await page.getByRole("button", { name: "历史" }).click();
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
  await page.getByRole("button", { name: "历史" }).click();
  await expect(page.getByRole("spinbutton", { name: "最大条数" })).toHaveValue("1");
});

test("a hotkey that fails to register is not stored by the next settings save", async ({ page }) => {
  await openHistory(page, history());
  await page.getByRole("button", { name: "设置" }).click();
  await page.evaluate(() => {
    window.__movoE2E.failNextHotkey = true;
  });
  await page.getByRole("button", { name: "录制" }).click();
  await page.getByPlaceholder("按下按键…").press("Control+Shift+K");
  await expect(page.getByRole("status")).toContainText("全局热键");
  await expect(page.getByText("Ctrl + Shift + K")).toHaveCount(0);
  await page.getByRole("button", { name: "历史" }).click();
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
  const pin = page.getByLabel("新 PIN（4 位以上）");
  await pin.fill("12");
  await page.getByRole("button", { name: "保存" }).click();
  await expect(page.getByRole("status")).toContainText("请输入至少 4 位数字");
  await expect(pin).toBeVisible();
  await pin.fill("1234");
  await page.getByRole("button", { name: "保存" }).click();
  await expect(page.getByRole("status")).toContainText("PIN 已保存");
  await page.reload();
  const gate = page.getByLabel("输入 PIN");
  await gate.fill("0000");
  await gate.press("Enter");
  await expect(page.getByRole("alert")).toContainText("PIN 错误");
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
  await expect(page.getByText("选择一项预览")).toHaveCount(0);
  await search.press("Enter");
  await expect.poll(() => pastes(page)).toEqual([]);
  await expect(page.getByRole("status")).toContainText("没有匹配");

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
  await page.evaluate(() => {
    window.__movoE2E.failSearch = false;
  });
  await page.getByRole("button", { name: "重试" }).click();
  await expect(page.getByRole("option", { name: /明天开会讨论预算/ })).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("Enter in a snippet inserts a newline and does not paste", async ({ page }) => {
  await openHistory(page, history());
  await page.getByRole("button", { name: "新建片段" }).click();
  const box = page.getByRole("textbox", { name: "新建片段" });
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
  await expect(page.getByRole("contentinfo")).toContainText("清除");
  await search.press("Escape");
  await expect(search).toHaveValue("");
  await expect(page.getByRole("option", { name: /deploy checklist/ })).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.__movoE2E.hides)).toBe(0);
  await expect(page.getByRole("contentinfo")).toContainText("关闭");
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

async function replaceItems(page: Page, items: SeedItem[]) {
  await page.evaluate((next) => {
    const db = JSON.parse(localStorage.getItem("movo-e2e-db") || "{}");
    db.items = next;
    localStorage.setItem("movo-e2e-db", JSON.stringify(db));
  }, items);
  await page.reload();
  await expect(page.getByRole("combobox", { name: "搜索剪贴板历史…" })).toBeVisible();
}

test("a filter reaches clips older than the recent page, and Enter pastes that clip", async ({ page }) => {
  const now = Date.now();
  const rows: SeedItem[] = [
    item({
      id: "img-old",
      kind: "image",
      preview_text: "whiteboard.png",
      plain_text: null,
      has_image: true,
      created_at: now - 500_000_000,
      updated_at: now - 500_000_000,
    }),
    item({
      id: "key-old",
      preview_text: "sk-live-old",
      is_sensitive: true,
      secret_kind: "key",
      created_at: now - 400_000_000,
      updated_at: now - 400_000_000,
    }),
  ];
  for (let i = 0; i < 205; i++) {
    rows.push(
      item({
        id: `n${i}`,
        preview_text: `note ${i}`,
        created_at: now - i * 1000,
        updated_at: now - i * 1000,
      }),
    );
  }
  // The page cap is 200. A URL that long is rejected by the dev server, so the
  // rows are written into the same localStorage store the overlay reloads.
  await openHistory(page, [item({ id: "seed", preview_text: "seed" })]);
  await replaceItems(page, rows);
  await expect(page.getByRole("option", { name: /note 0/ })).toBeVisible();
  await expect(page.getByRole("status")).toContainText("只显示最近 200 条，更早的用搜索");
  await expect(page.locator(".count")).toHaveText("200+ 项");
  await expect(page.getByRole("option", { name: /whiteboard\.png/ })).toHaveCount(0);
  await page.getByRole("button", { name: "图片" }).click();
  await expect(page.getByRole("status")).toHaveCount(0);
  await expect(page.locator(".count")).toHaveText("1 项");
  const image = page.getByRole("option", { name: /whiteboard\.png/ });
  await expect(image).toBeVisible();
  await expect(image).toContainText("whiteboard.png");
  await expect(page.getByRole("option", { name: /note 0/ })).toHaveCount(0);
  await page.getByRole("combobox", { name: "搜索剪贴板历史…" }).press("Enter");
  await expect.poll(() => pastes(page)).toEqual(["img-old"]);
  await page.reload();
  await page.getByRole("button", { name: "图片" }).click();
  await expect(page.getByRole("option", { name: /whiteboard\.png/ })).toBeVisible();

  await page.getByRole("button", { name: "密钥" }).click();
  await expect(page.getByRole("option", { name: /sk-live-old/ })).toBeVisible();
  await expect(page.getByRole("option", { name: /whiteboard\.png/ })).toHaveCount(0);
});

test("deleting the selection follows that clip when a newer one arrives", async ({ page }) => {
  await openHistory(page, history());
  await page.getByRole("option", { name: /favorite link/ }).click();
  await page.getByRole("button", { name: "删除" }).click();
  await expect(page.getByRole("option", { name: /favorite link/ })).toHaveCount(0);
  await expect(page.getByRole("option", { selected: true })).toContainText("明天开会讨论预算");
  await page.evaluate(() => {
    window.__movoE2E.capture({ id: "fresh", preview_text: "just copied" });
  });
  await expect(page.getByRole("option", { name: /just copied/ })).toBeVisible();
  await expect(page.getByRole("option", { selected: true })).toContainText("明天开会讨论预算");
  await page.getByRole("combobox", { name: "搜索剪贴板历史…" }).press("Enter");
  await expect.poll(() => pastes(page)).toEqual(["zh"]);
  await page.reload();
  await expect(page.getByRole("option", { name: /just copied/ })).toBeVisible();
  await expect(page.getByRole("option", { name: /favorite link/ })).toHaveCount(0);
});

test("summoning the overlay leaves settings and applies an unsaved limit", async ({ page }) => {
  await openHistory(page, history());
  await page.getByRole("button", { name: "设置" }).click();
  await page.getByRole("button", { name: "历史" }).click();
  await page.getByRole("spinbutton", { name: "最大条数" }).fill("1");
  await page.evaluate(() => window.__movoE2E.showOverlay());
  await expect(page.getByRole("button", { name: "历史" })).toHaveCount(0);
  await expect(page.getByRole("option", { name: /deploy checklist/ })).toBeVisible();
  await expect(page.getByRole("option", { name: /favorite link/ })).toBeVisible();
  await expect(page.getByRole("option", { name: /明天开会讨论预算/ })).toBeVisible();
  await expect(page.getByRole("option", { name: /old note/ })).toHaveCount(0);
  await page.getByRole("combobox", { name: "搜索剪贴板历史…" }).press("Enter");
  await expect.poll(() => pastes(page)).toEqual(["pin"]);
  await page.reload();
  await expect(page.getByRole("option", { name: /old note/ })).toHaveCount(0);
  await page.getByRole("button", { name: "设置" }).click();
  await page.getByRole("button", { name: "历史" }).click();
  await expect(page.getByRole("spinbutton", { name: "最大条数" })).toHaveValue("1");
});

test("paste sits beside the selected clip on a wide window", async ({ page }) => {
  await openHistory(page, history());
  const row = page.getByRole("option", { selected: true });
  const paste = page.getByRole("button", { name: "粘贴" });
  const rowBox = await row.boundingBox();
  const pasteBox = await paste.boundingBox();
  expect(rowBox && pasteBox).toBeTruthy();
  expect(Math.abs(pasteBox!.y - rowBox!.y)).toBeLessThan(160);
});

test("Shift+Enter pastes plain text, and a failed format still pastes the text", async ({ page }) => {
  const now = Date.now();
  await openHistory(page, [
    item({
      id: "rich",
      preview_text: "Hello world",
      plain_text: "Hello world",
      has_html: true,
      created_at: now,
      updated_at: now,
    }),
  ]);
  const search = page.getByRole("combobox", { name: "搜索剪贴板历史…" });
  await expect(page.getByRole("button", { name: /纯文本/ })).toBeVisible();
  await search.press("Shift+Enter");
  await expect.poll(() => page.evaluate(() => window.__movoE2E.plainFlags.slice())).toEqual([true]);

  await page.getByRole("button", { name: "粘贴" }).click();
  await expect.poll(() => page.evaluate(() => window.__movoE2E.plainFlags.slice())).toEqual([true, false]);

  await page.evaluate(() => {
    window.__movoE2E.failNextRich = true;
  });
  await page.getByRole("button", { name: "粘贴" }).click();
  await expect(page.getByRole("status")).toContainText("格式没贴上，已改为纯文本");
  await expect.poll(() => page.evaluate(() => window.__movoE2E.plainFlags.slice())).toEqual([true, false, true]);
  await expect.poll(() => pastes(page)).toEqual(["rich", "rich", "rich"]);
});

test("Shift+Enter during search pastes the first match as plain text", async ({ page }) => {
  const now = Date.now();
  await openHistory(page, [
    item({
      id: "rich",
      preview_text: "Hello world",
      plain_text: "Hello world",
      has_html: true,
      created_at: now,
      updated_at: now,
    }),
    item({ id: "other", preview_text: "unrelated", created_at: now - 5000, updated_at: now - 5000 }),
  ]);
  await page.evaluate(() => {
    window.__movoE2E.searchDelayMs = 350;
  });
  const search = page.getByRole("combobox", { name: "搜索剪贴板历史…" });
  await search.fill("Hello");
  await search.press("Shift+Enter");
  await expect.poll(() => pastes(page)).toEqual(["rich"]);
  await expect.poll(() => page.evaluate(() => window.__movoE2E.plainFlags.slice())).toEqual([true]);
});

test("a screenshot is found by the words in it", async ({ page }) => {
  const now = Date.now();
  await openHistory(page, [
    item({ id: "note", preview_text: "unrelated note", created_at: now - 1000, updated_at: now - 1000 }),
    item({
      id: "shot",
      kind: "image",
      preview_text: "Image 12×8",
      plain_text: "发票号码",
      has_image: true,
      created_at: now,
      updated_at: now,
    }),
  ]);
  const search = page.getByRole("combobox", { name: "搜索剪贴板历史…" });
  await search.fill("发票");
  await expect(page.getByRole("option", { name: /发票号码/ })).toBeVisible();
  await expect(page.getByRole("option", { name: /unrelated/ })).toHaveCount(0);
  await page.getByRole("button", { name: /纯文本/ }).click();
  await expect.poll(() => page.evaluate(() => window.__movoE2E.plainFlags.slice())).toEqual([true]);
  await search.press("Enter");
  await expect.poll(() => page.evaluate(() => window.__movoE2E.plainFlags.slice())).toEqual([true, false]);
  await expect.poll(() => pastes(page)).toEqual(["shot", "shot"]);
});

test("plain paste of an image without words says there is nothing to paste", async ({ page }) => {
  await openHistory(page, [
    item({
      id: "shot",
      kind: "image",
      preview_text: "Image 4×4",
      plain_text: null,
      has_image: true,
    }),
  ]);
  await expect(page.getByRole("button", { name: /纯文本/ })).toHaveCount(0);
  await page.getByRole("combobox", { name: "搜索剪贴板历史…" }).press("Shift+Enter");
  await expect(page.getByRole("status")).toContainText("这张图没有可粘贴的文字");
  await expect.poll(() => pastes(page)).toEqual([]);
});

test("pairing fields use their visible labels", async ({ page }) => {
  await openHistory(page, history());
  await page.getByRole("button", { name: "设置" }).click();
  await page.getByRole("button", { name: "设备" }).click();
  await page.getByRole("button", { name: "输入配对码" }).click();
  await expect(page.getByRole("textbox", { name: "粘贴对方设备的令牌" })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "6 位配对码" })).toBeVisible();
});

test("the lock and update rows say what they actually do", async ({ page }) => {
  await openHistory(page, history());
  await page.getByRole("button", { name: "设置" }).click();
  await expect(page.getByText("只挡住窗口。历史文件未加密。")).toBeVisible();
  await expect(page.getByText("未签名时请到发布页下载")).toBeVisible();
  await page.evaluate(() => {
    window.__movoE2E.updateMode = "object";
  });
  await page.getByRole("button", { name: "检查更新" }).click();
  const notice = page.locator(".notice");
  await expect(notice).toHaveText("未签名时请到发布页下载");
  await expect(notice).not.toContainText("object Object");
});

test("narrow window keeps paste reachable and reduced motion removes transitions", async ({ page }) => {
  await openHistory(page, history());
  await page.setViewportSize({ width: 520, height: 700 });
  const paste = page.getByRole("button", { name: "粘贴" });
  await expect(paste).toBeVisible();
  await paste.click();
  await expect.poll(() => pastes(page)).toEqual(["pin"]);

  await page.emulateMedia({ reducedMotion: "reduce" });
  const duration = await page.locator(".chip").first().evaluate((el) => getComputedStyle(el).transitionDuration);
  expect(duration).toBe("0s");
});
