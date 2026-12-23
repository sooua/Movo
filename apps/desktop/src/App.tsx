import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type KeyboardEvent, type MouseEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { startDrag } from "@crabnebula/tauri-plugin-drag";
import { listen } from "@tauri-apps/api/event";
import { AnimatePresence, motion, useReducedMotion, type HTMLMotionProps } from "motion/react";
import { Hash, Layers } from "lucide-react";
import { Alert } from "./components/arc/alert/alert";
import { Button } from "./components/arc/button/button";
import { Kbd } from "./components/arc/kbd/kbd";
import { motionTokens } from "./components/arc/motion-tokens";
import { AiDialog } from "./history/AiDialog";
import type { ItemActions } from "./history/Detail";
import { EditDialog } from "./history/EditDialog";
import { HistoryView, type MultiActions, type Phase } from "./history/HistoryView";
import { LabelDialog } from "./history/LabelDialog";
import { ShortcutsDialog } from "./history/ShortcutsDialog";
import { SnippetDialog } from "./history/SnippetDialog";
import { fill, Lang, loadLang, saveLang, t, type Key } from "./i18n";
import { appName, expandVariables, hasVariables, isSnippet, mergedText } from "./lib/smart";
import { applyTheme, loadTheme, saveTheme, type Theme } from "./lib/theme";
import { dayStart } from "./lib/format";
import type { Config, DeviceRow, Filter, Item, Since } from "./lib/types";
import { PinGate } from "./lock/PinGate";
import { Settings } from "./settings/Settings";
import { ConfirmDialog } from "./ui/ConfirmDialog";
import { TitleBar } from "./ui/TitleBar";
import { Toast, type Notice } from "./ui/Toast";

/** Rows fetched per page of history. */
const PAGE = 200;

/** Calendar days before today each range reaches back to. */
const SINCE_DAYS: Record<Exclude<Since, "any">, number> = { today: 0, week: 6, month: 29 };

/** The backend's form of the list filters (`ItemFilter` in the store). */
function itemFilter(filter: Filter, favOnly: boolean, source: string, since: Since) {
  return {
    kind: filter === "all" || filter === "sensitive" ? null : filter,
    sensitive: filter === "sensitive",
    favorite: favOnly,
    source_app: source.startsWith("app:") ? source.slice(4) : null,
    label: source.startsWith("group:") ? source.slice(6) : null,
    since: since === "any" ? null : dayStart(SINCE_DAYS[since]),
  };
}

type View = "history" | "settings" | "locked";

export function App() {
  const reduce = useReducedMotion();
  const [items, setItems] = useState<Item[]>([]);
  const [query, setQuery] = useState("");
  // The query and filters the current `items` answer, and whether the last search worked.
  const [resultKey, setResultKey] = useState<string | null>(null);
  const [phase, setPhase] = useState<Phase>("loading");
  const [filter, setFilter] = useState<Filter>("all");
  const [favOnly, setFavOnly] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  // How many rows to fetch; grows a page at a time as the list is scrolled.
  const [limit, setLimit] = useState(PAGE);
  const [selected, setSelected] = useState(0);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [tick, setTick] = useState(0);
  const [summon, setSummon] = useState(0);
  const [armPaste, setArmPaste] = useState(false);
  const [pasteBusy, setPasteBusy] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [lang, setLang] = useState<Lang>(loadLang());
  const [theme, setTheme] = useState<Theme>(loadTheme());
  const [deviceCount, setDeviceCount] = useState(0);
  const [paused, setPaused] = useState(false);
  const [snippetOpen, setSnippetOpen] = useState(false);
  // null until the backend says whether a PIN is set: nothing is shown before that.
  const [locked, setLocked] = useState<boolean | null>(null);
  const [needsAx, setNeedsAx] = useState(false);
  const [os, setOs] = useState("windows");
  const [source, setSource] = useState("all");
  const [since, setSince] = useState<Since>("any");
  const [marked, setMarked] = useState<Set<string>>(new Set());
  // Rows being deleted: they fold away while the list is fetched again.
  const [leaving, setLeaving] = useState<Set<string>>(new Set());
  const [editText, setEditText] = useState<string | null>(null);
  // The rich-text item being edited, whose formatting can become Markdown.
  const [editHtmlId, setEditHtmlId] = useState<string | null>(null);
  const [labelItem, setLabelItem] = useState<Item | null>(null);
  const [confirmMany, setConfirmMany] = useState(false);
  const [queueLeft, setQueueLeft] = useState(0);
  const [aiItem, setAiItem] = useState<Item | null>(null);
  // AI actions show only once an endpoint and model are set up.
  const [aiReady, setAiReady] = useState(false);
  // Row a Shift-click range starts from (the last plain or Ctrl click).
  const anchorRef = useRef(0);
  const searchRef = useRef<HTMLInputElement>(null);
  const noticeTimer = useRef<number>(0);
  // Last item the user explicitly selected, by id: lets selection survive a
  // background re-capture reordering the list. Cleared when the query changes,
  // so Enter pastes the new first match.
  const selectedIdRef = useRef<string | null>(null);
  const queryRef = useRef(query);
  // What the list is asked to show, and the last such request that was answered.
  const viewKey = JSON.stringify([query, filter, favOnly, source, since]);
  const viewKeyRef = useRef(viewKey);
  const answeredKey = useRef(viewKey);
  const answeredLimit = useRef(0);
  // The next page could not be loaded; the rows already here stay.
  const [moreFailed, setMoreFailed] = useState(false);
  const pasting = useRef(false);
  // Set when the overlay is dismissed or the query changes, so a search that
  // finishes afterwards cannot paste into the app that just took focus.
  const suppressArmedPaste = useRef(false);
  // Settings saves its pending edits before it closes.
  const flushSettings = useRef<(() => Promise<void>) | null>(null);
  const tr = (k: Key) => t(lang, k);

  useEffect(() => applyTheme(theme), [theme]);
  useEffect(() => {
    document.documentElement.lang = lang === "zh" ? "zh-CN" : "en";
  }, [lang]);

  // Relabel the tray menu in the current language (the Rust-built tray starts
  // in English until the UI pushes the locale here).
  useEffect(() => {
    invoke("set_tray_labels", {
      show: t(lang, "tray_show"),
      pause: t(lang, "pause_capture"),
      quit: t(lang, "tray_quit"),
    }).catch(() => {});
  }, [lang]);

  useEffect(() => {
    const queryChanged = queryRef.current !== query;
    queryRef.current = query;
    if (viewKeyRef.current !== viewKey) disarmPaste();
    viewKeyRef.current = viewKey;
    let alive = true;
    const timer = window.setTimeout(
      async () => {
        try {
          const rows = await invoke<Item[]>("search_items", { query, limit, filter: itemFilter(filter, favOnly, source, since) });
          if (!alive) return;
          setItems(rows);
          setResultKey(viewKey);
          setPhase("ready");
          setMoreFailed(false);
          answeredLimit.current = limit;
          if (answeredKey.current !== viewKey) {
            answeredKey.current = viewKey;
            // A new query or filter means "find this", not "keep the row I hovered".
            selectedIdRef.current = null;
            setSelected(0);
          }
        } catch {
          if (!alive) return;
          const isNextPage = answeredKey.current === viewKey && answeredLimit.current > 0 && limit > answeredLimit.current;
          if (isNextPage) {
            setMoreFailed(true);
            return;
          }
          setPhase("error");
          disarmPaste();
        }
      },
      queryChanged ? 120 : 0,
    );
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [viewKey, tick, limit]);

  const refreshAi = () =>
    invoke<Config>("get_config")
      .then((c) => setAiReady(!!c.ai_base_url?.trim() && !!c.ai_model?.trim()))
      .catch(() => {});

  // Locks when a PIN is set. The last answer is kept so hiding the window can
  // lock at once instead of waiting for the next one.
  const pinSet = useRef(false);
  const checkPin = () =>
    invoke<boolean>("pin_is_set").then((set) => {
      pinSet.current = set;
      return set;
    });
  const relock = () => {
    if (pinSet.current) setLocked(true);
    return checkPin().then(setLocked).catch(() => setLocked((l) => l ?? false));
  };

  const refreshDevices = () =>
    invoke<DeviceRow[]>("list_devices").then((d) => setDeviceCount(d.length)).catch(() => {});

  useEffect(() => {
    refreshDevices();
    refreshAi();
    invoke<boolean>("get_paused").then(setPaused).catch(() => {});
    void relock();
    invoke<string>("platform").then(setOs).catch(() => {});
    const uns = [
      listen("clip-added", () => setTick((n) => n + 1)),
      listen("device-paired", refreshDevices),
      listen<boolean>("capture-paused", (e) => setPaused(e.payload)),
      listen<number>("paste-queue", (e) => {
        setQueueLeft((prev) => {
          if (prev > 0 && e.payload === 0) flash(t(loadLang(), "queue_done"));
          return e.payload;
        });
      }),
      listen("app-icon", () => setIconRev((n) => n + 1)),
      listen("overlay-shown", () => {
        disarmPaste();
        setSummon((n) => n + 1);
        setQuery("");
        setFilter("all");
        setFavOnly(false);
        setSource("all");
        setSince("any");
        setLimit(PAGE);
        setMarked(new Set());
        setSelected(0);
        selectedIdRef.current = null;
        setTick((n) => n + 1);
        // Already locked when it was hidden; this covers a hide that was missed.
        void relock();
        searchRef.current?.focus();
      }),
      listen("overlay-hidden", () => {
        disarmPaste();
        setHelpOpen(false);
        setSummon((n) => n + 1);
        // Lock now, not on the next summon, so history never flashes by first.
        void relock();
      }),
    ];
    return () => uns.forEach((u) => u.then((f) => f()));
  }, []);

  // Source filter options: the apps items came from, then snippet groups. They
  // cover the whole history, not just the rows the current filter loaded.
  const [{ apps, labels: groups }, setHistorySources] = useState<{ apps: string[]; labels: string[] }>({ apps: [], labels: [] });
  useEffect(() => {
    let alive = true;
    invoke<{ apps: string[]; labels: string[] }>("item_sources")
      .then((s) => alive && setHistorySources(s))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [tick]);
  // Source-app icons (data URLs), fetched per new set of apps and when the
  // backend finds one it was missing; apps without one show their first letter.
  const [iconRev, setIconRev] = useState(0);
  const [appIcons, setAppIcons] = useState<Record<string, string>>({});
  const appKeys = apps.join("\n");
  useEffect(() => {
    if (!appKeys) return;
    let alive = true;
    invoke<Record<string, string>>("app_icons", { apps: appKeys.split("\n") })
      .then((m) => alive && setAppIcons((prev) => ({ ...prev, ...m })))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [appKeys, iconRev]);
  const sources = useMemo(() => {
    return [
      { value: "all", label: t(lang, "all_sources"), icon: <Layers size={16} strokeWidth={1.75} /> },
      ...apps
        .map((raw) => [raw, appName(raw) ?? raw])
        .sort((a, b) => a[1].localeCompare(b[1]))
        .map(([raw, name]) => ({
          value: `app:${raw}`,
          label: name,
          icon: appIcons[raw] ? (
            <img src={appIcons[raw]} alt="" data-testid="source-icon" />
          ) : (
            <span className="appLetter">{name.charAt(0).toUpperCase()}</span>
          ),
        })),
      ...groups.map((g) => ({ value: `group:${g}`, label: g, icon: <Hash size={16} strokeWidth={1.75} /> })),
    ];
  }, [apps, groups, lang, appIcons]);

  // A new search or filter starts a fresh selection.
  useEffect(() => setMarked(new Set()), [query, filter, favOnly, source, since]);

  useEffect(() => {
    if (selected >= items.length) setSelected(Math.max(0, items.length - 1));
  }, [items.length, selected]);

  // After a list refetch (e.g. a new clip captured while browsing), keep the
  // user's chosen item selected by id instead of letting the index slide.
  useEffect(() => {
    const id = selectedIdRef.current;
    if (id == null) return;
    const idx = items.findIndex((v) => v.id === id);
    if (idx >= 0) setSelected(idx);
  }, [items]);

  function pick(i: number) {
    setSelected(i);
    selectedIdRef.current = items[i]?.id ?? null;
  }

  // Plain click selects one row; Ctrl/Cmd toggles a row into the selection;
  // Shift selects the range from the anchor.
  function rowClick(i: number, e: MouseEvent) {
    const id = items[i]?.id;
    if (!id) return;
    pick(i);
    if (e.shiftKey) {
      const [a, b] = [Math.min(anchorRef.current, i), Math.max(anchorRef.current, i)];
      setMarked(new Set(items.slice(a, b + 1).map((v) => v.id)));
    } else if (e.metaKey || e.ctrlKey) {
      // Read the anchor now: the updater runs later, after it has moved.
      const anchorId = items[anchorRef.current]?.id;
      setMarked((prev) => {
        const next = new Set(prev);
        if (next.size === 0 && anchorId) next.add(anchorId);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      });
      anchorRef.current = i;
    } else {
      setMarked(new Set());
      anchorRef.current = i;
    }
  }

  const markedItems = items.filter((it) => marked.has(it.id));
  // With several rows selected, the keys do what the selection panel's buttons do.
  const many = markedItems.length > 1;
  const canMerge = many && mergedText(markedItems) !== "";

  function showNotice(next: Notice | null, ms = 2500) {
    setNotice(next);
    window.clearTimeout(noticeTimer.current);
    if (next) noticeTimer.current = window.setTimeout(() => setNotice(null), ms);
  }
  function flash(text: string) {
    showNotice({ text });
  }

  const resultsReady = phase === "ready" && viewKey === resultKey;
  // A full page came back, so there may be more behind it.
  const hasMore = resultsReady && items.length >= limit;
  const loadMore = useCallback(() => setLimit((l) => l + PAGE), []);

  function disarmPaste() {
    suppressArmedPaste.current = true;
    setArmPaste(false);
  }

  // Enter pressed while a search was still running pastes its first match once
  // the results arrive, unless the window was dismissed in the meantime.
  useEffect(() => {
    if (!armPaste || !resultsReady || suppressArmedPaste.current) return;
    setArmPaste(false);
    const it = items[0];
    void (async () => {
      const shown = await invoke<boolean>("overlay_visible");
      if (suppressArmedPaste.current || !shown) return;
      if (it) void activate(it);
      else flash(tr("empty_search"));
    })();
    // activate/flash close over the render that observed fresh results.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [armPaste, resultsReady, items]);

  async function afterPaste(pasted: boolean) {
    if (pasted) return;
    flash(tr("paste_manual"));
    // On macOS auto-paste needs Accessibility permission; guide the user.
    // The command returns true off macOS, so this never fires elsewhere.
    const trusted = await invoke<boolean>("accessibility_trusted");
    if (!trusted) setNeedsAx(true);
  }
  // One paste at a time: a second Enter while the first is in flight is ignored.
  async function runPaste(send: () => Promise<boolean>) {
    if (pasting.current) return;
    pasting.current = true;
    setPasteBusy(true);
    try {
      await afterPaste(await send());
    } catch {
      flash(tr("paste_failed"));
    } finally {
      pasting.current = false;
      setPasteBusy(false);
    }
  }
  const pasteText = (text: string) => runPaste(() => invoke<boolean>("paste_text", { text }));
  async function activate(it: Item, plain = false) {
    // Snippets fill their variables at paste time.
    const text = it.plain_text ?? "";
    if (isSnippet(it) && hasVariables(text)) {
      const clip = (await invoke<string | null>("clipboard_text").catch(() => null)) ?? "";
      return pasteText(expandVariables(text, clip));
    }
    return runPaste(() => invoke<boolean>("paste_item", { id: it.id, plain }));
  }
  async function copyOnly(it: Item) {
    try {
      await invoke("copy_item", { id: it.id });
      flash(tr("copied"));
    } catch {
      flash(tr("copy_failed"));
    }
  }
  async function copyText(text: string) {
    try {
      await invoke("copy_text", { text });
      flash(tr("copied"));
    } catch {
      flash(tr("copy_failed"));
    }
  }
  async function undoDelete(id: string) {
    try {
      if (!(await invoke<boolean>("restore_item", { id }))) return flash(tr("restore_failed"));
      setRowLeaving(id, false);
      showNotice(null);
      setTick((n) => n + 1);
    } catch {
      flash(tr("restore_failed"));
    }
  }
  function setRowLeaving(id: string, on: boolean) {
    setLeaving((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  }
  async function del(id: string) {
    if (leaving.has(id)) return;
    // The cursor moves on at once, so a second Delete takes the next row.
    const i = items.findIndex((v) => v.id === id);
    if (i === selected) {
      const free = (v: Item) => v.id !== id && !leaving.has(v.id);
      const next = items.slice(i).find(free) ?? items.slice(0, i).reverse().find(free);
      if (next) pick(items.indexOf(next));
    }
    setRowLeaving(id, true);
    const folded = new Promise((r) => window.setTimeout(r, reduce ? 0 : motionTokens.duration.fast * 1000));
    try {
      await invoke("delete_item", { id });
      showNotice({ text: tr("deleted"), actionLabel: tr("undo"), onAction: () => void undoDelete(id) }, 6000);
      await folded;
      setTick((n) => n + 1);
    } catch {
      setRowLeaving(id, false);
      flash(tr("delete_failed"));
    }
  }
  async function mutate(cmd: string, args: Record<string, unknown>) {
    try {
      await invoke(cmd, args);
      setTick((n) => n + 1);
    } catch {
      flash(tr("action_failed"));
    }
  }
  async function saveSnippet(text: string, label = "", abbrev = "") {
    try {
      await invoke("add_snippet", { text, label: label || null, abbrev: abbrev || null });
      setTick((n) => n + 1);
    } catch (e) {
      const code = String(e);
      // The dialog explains abbreviation problems next to the field.
      if (code === "abbrev_taken" || code === "abbrev_invalid") throw code;
      flash(tr("snippet_failed"));
      throw new Error("snippet not saved");
    }
  }
  async function saveMeta(it: Item, label: string, abbrev: string) {
    if (abbrev !== it.abbrev) {
      // Rejects with the code the dialog shows; nothing else is saved then.
      await invoke("set_abbrev", { id: it.id, abbrev });
    }
    if (label !== it.label) await mutate("set_label", { id: it.id, label });
    else setTick((n) => n + 1);
  }
  async function openPath(path: string, reveal: boolean) {
    try {
      await invoke("open_path", { path, reveal });
    } catch (e) {
      flash(String(e) === "file_missing" ? tr("file_missing") : String(e));
    }
  }
  async function openUrl(url: string) {
    try {
      await invoke("open_url", { url });
    } catch (e) {
      flash(String(e));
    }
  }

  // Text and links drag as text; images and files drag as real files.
  async function dragItem(it: Item, e: DragEvent) {
    if (it.kind === "text" || it.kind === "url") {
      const text = it.plain_text ?? it.preview_text;
      e.dataTransfer.setData("text/plain", text);
      if (it.kind === "url") e.dataTransfer.setData("text/uri-list", text);
      e.dataTransfer.effectAllowed = "copy";
      return;
    }
    e.preventDefault();
    try {
      const { paths, icon } = await invoke<{ paths: string[]; icon: string }>("drag_payload", { id: it.id });
      await startDrag({ item: paths, icon });
    } catch (err) {
      flash(`${tr("drag_failed")}: ${err}`);
    }
  }

  const actions: ItemActions = {
    paste: (it, plain) => void activate(it, plain),
    copy: (it) => void copyOnly(it),
    edit: (it) => {
      setEditHtmlId(it.has_html ? it.id : null);
      setEditText(it.plain_text ?? it.preview_text);
    },
    group: (it) => setLabelItem(it),
    star: (id) => void mutate("toggle_favorite", { id }),
    pin: (id) => void mutate("toggle_pin", { id }),
    del: (id) => void del(id),
    copyText: (text) => void copyText(text),
    open: (url) => void openUrl(url),
    openPath: (path, reveal) => void openPath(path, reveal),
    ai: aiReady ? (it) => setAiItem(it) : undefined,
  };

  const multi: MultiActions = {
    queue: async () => {
      try {
        await invoke("start_paste_queue", { ids: markedItems.map((it) => it.id) });
        setMarked(new Set());
      } catch (e) {
        flash(String(e));
      }
    },
    mergePaste: () => void pasteText(mergedText(markedItems)),
    mergeCopy: () => void copyText(mergedText(markedItems)),
    del: () => setConfirmMany(true),
    clear: () => setMarked(new Set()),
  };

  async function deleteMarked() {
    await mutate("delete_items", { ids: markedItems.map((it) => it.id) });
    setMarked(new Set());
  }

  async function leaveSettings() {
    try {
      await flushSettings.current?.();
    } catch {
      return; // Settings already said what went wrong; stay so it can be fixed.
    }
    setShowSettings(false);
    refreshAi();
    checkPin().catch(() => {});
  }

  function toggleTheme() {
    const next: Theme = theme === "dark" ? "light" : "dark";
    setTheme(next);
    saveTheme(next);
  }
  function changeLang(next: Lang) {
    setLang(next);
    saveLang(next);
  }

  function clearSearch() {
    disarmPaste();
    setQuery("");
    searchRef.current?.focus();
  }

  const view: View = locked !== false ? "locked" : showSettings ? "settings" : "history";

  function onKeyDown(e: KeyboardEvent) {
    // Dialogs and settings own their keys.
    if (view !== "history" || document.querySelector('[role="dialog"]')) return;
    // So do open menus: they render outside this element, but React still
    // passes their key events up to it.
    if (!e.currentTarget.contains(e.target as Node)) return;
    const target = e.target;
    const inSearch = target === searchRef.current;
    // List shortcuts belong to the search box. Other fields and buttons keep
    // their own Enter / Backspace, so activating a button never also pastes.
    if (target instanceof HTMLElement && target.closest("textarea, select, button, input") && !inSearch) return;
    const mod = e.metaKey || e.ctrlKey;
    if (e.key === "?" && !mod && !(inSearch && (searchRef.current?.value ?? "").length > 0)) {
      // "?" opens the shortcut list unless it is part of a search being typed.
      e.preventDefault();
      setHelpOpen(true);
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const last = Math.max(items.length - 1, 0);
      const next = e.key === "ArrowDown" ? Math.min(last, selected + 1) : Math.max(0, selected - 1);
      if (e.shiftKey && items[next]) {
        // Shift+arrows grow the selection from the current row.
        const from = items[selected]?.id;
        setMarked((prev) => new Set([...prev, ...(from ? [from] : []), items[next].id]));
      }
      pick(next);
    } else if (mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "c") {
      // Copying selected search text stays a normal copy.
      const field = searchRef.current;
      if (inSearch && field && (field.selectionEnd ?? 0) > (field.selectionStart ?? 0)) return;
      e.preventDefault();
      const it = items[selected];
      if (many) canMerge && multi.mergeCopy();
      else if (it) void copyOnly(it);
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (!resultsReady) {
        // After a failed search there is nothing to wait for; arming here would
        // paste the moment the user clicks Retry, which they did not ask for.
        if (phase === "error") return;
        suppressArmedPaste.current = false;
        setArmPaste(true);
        return;
      }
      const it = items[selected];
      if (many) void multi.queue();
      else if (it) void activate(it, e.shiftKey);
    } else if (e.key === "Escape") {
      e.preventDefault();
      disarmPaste();
      // Clear what's there first; close only when nothing is left to clear.
      if (marked.size > 0) setMarked(new Set());
      else if ((searchRef.current?.value ?? "").length > 0) setQuery("");
      else void invoke("hide_overlay");
    } else if (mod && e.key.toLowerCase() === "e") {
      const it = items[selected];
      if (it && (it.kind === "text" || it.kind === "url")) {
        e.preventDefault();
        actions.edit(it);
      }
    } else if (mod && e.key >= "1" && e.key <= "9") {
      e.preventDefault();
      if (!resultsReady) return;
      const it = items[Number(e.key) - 1];
      if (it) void activate(it);
    } else if ((e.key === "Delete" || e.key === "Backspace") && mod) {
      // Ctrl/Cmd+Backspace deletes a word in the search box. It only deletes
      // the selected clip when that box is empty.
      if (inSearch && (searchRef.current?.value ?? "").length > 0) return;
      e.preventDefault();
      const it = items[selected];
      if (many) multi.del();
      else if (it) void del(it.id);
    }
  }

  const platform = os === "macos" ? "mac" : "pc";
  const viewMotion: HTMLMotionProps<"div"> = {
    initial: reduce ? { opacity: 0 } : { opacity: 0, scale: 0.99 },
    animate: { opacity: 1, scale: 1 },
    exit: { opacity: 0, transition: { duration: motionTokens.duration.instant } },
    transition: { duration: motionTokens.duration.standard, ease: [...motionTokens.ease.enter] },
  };

  return (
    <div className="app" onKeyDown={onKeyDown}>
      <TitleBar
        tr={tr}
        count={phase === "loading" && items.length === 0 ? null : `${items.length}${hasMore ? "+" : ""}`}
        paused={paused}
        deviceCount={deviceCount}
        theme={theme}
        locked={locked !== false}
        inSettings={showSettings}
        onHome={() => void leaveSettings()}
        onToggleTheme={toggleTheme}
        onToggleSettings={() => (showSettings ? void leaveSettings() : setShowSettings(true))}
        onClose={() => {
          disarmPaste();
          void invoke("hide_overlay");
        }}
      />

      {view === "locked" ? (
        // Outside AnimatePresence: locking removes history at once, without an
        // exit animation that would wait for the hidden window to come back.
        <div className="view">{locked && <PinGate key={summon} tr={tr} onUnlock={() => setLocked(false)} />}</div>
      ) : (
      <AnimatePresence mode="wait" initial={false}>
        <motion.div key={view} className="view" {...viewMotion}>
          {view === "settings" ? (
            <Settings
              tr={tr}
              lang={lang}
              os={os}
              onLang={changeLang}
              onClose={() => void leaveSettings()}
              onBindFlush={(fn) => {
                flushSettings.current = fn;
              }}
              flash={flash}
              refresh={() => setTick((n) => n + 1)}
            />
          ) : (
            <HistoryView
              tr={tr}
              items={items}
              selected={selected}
              marked={marked}
              leaving={leaving}
              phase={phase}
              resultsReady={resultsReady}
              pasteBusy={pasteBusy}
              query={query}
              filter={filter}
              favOnly={favOnly}
              source={source}
              since={since}
              sources={sources}
              platform={platform}
              searchRef={searchRef}
              hasMore={hasMore}
              moreFailed={moreFailed}
              summon={summon}
              onQuery={(q) => {
                setArmPaste(false);
                setQuery(q);
                setLimit(PAGE);
              }}
              onClearSearch={clearSearch}
              onRetry={() => setTick((n) => n + 1)}
              onFilter={(f) => {
                setFilter(f);
                setLimit(PAGE);
                selectedIdRef.current = null;
                setSelected(0);
              }}
              onFavOnly={(on) => {
                setFavOnly(on);
                setLimit(PAGE);
                selectedIdRef.current = null;
                setSelected(0);
              }}
              onSource={(s) => {
                setSource(s);
                setLimit(PAGE);
              }}
              onSince={(s) => {
                setSince(s);
                setLimit(PAGE);
              }}
              onClearFilters={() => {
                setFilter("all");
                setFavOnly(false);
                setSource("all");
                setSince("any");
                setLimit(PAGE);
                searchRef.current?.focus();
              }}
              onLoadMore={loadMore}
              onRowClick={rowClick}
              onDragItem={dragItem}
              onNewSnippet={() => setSnippetOpen(true)}
              actions={actions}
              multi={multi}
            />
          )}
        </motion.div>
      </AnimatePresence>
      )}

      <div className="banner">
        <Alert open={queueLeft > 0} tone="info" title={fill(tr("queue_left"), { n: queueLeft })}>
          <Button variant="secondary" size="sm" className="bannerAction" onClick={() => invoke("cancel_paste_queue")} data-testid="queue-stop">
            {tr("queue_stop")}
          </Button>
        </Alert>
        <Alert open={needsAx} tone="warning" title={tr("ax_needed")} onDismiss={() => setNeedsAx(false)}>
          <Button
            variant="secondary"
            size="sm"
            className="bannerAction"
            onClick={() => {
              invoke("open_accessibility_settings");
              setNeedsAx(false);
            }}
          >
            {tr("ax_open")}
          </Button>
        </Alert>
      </div>

      {view === "history" && (
        <footer className="hints">
          {items.length > 0 && (
            <>
              <span>
                <Kbd keys="enter" size="sm" platform={platform} /> {tr(many ? "paste_queue" : "hint_paste")}
              </span>
              <span className="hintExtra">
                <Kbd keys="mod" size="sm" platform={platform} />
                <Kbd size="sm">1–9</Kbd> {tr("hint_quick")}
              </span>
            </>
          )}
          {/* Says what Escape does right now. */}
          <span data-testid="hint-esc">
            <Kbd keys="esc" size="sm" platform={platform} /> {tr(marked.size > 0 ? "clear_selection" : query ? "clear_search" : "hint_close")}
          </span>
          {!many && items[selected]?.has_html && (
            <span className="hintExtra">
              <Kbd keys={["shift", "enter"]} size="sm" platform={platform} /> {tr("hint_plain")}
            </span>
          )}
          <button
            type="button"
            className="hintsMore"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setHelpOpen(true)}
            aria-keyshortcuts="?"
            data-testid="open-shortcuts"
          >
            <Kbd size="sm">?</Kbd> {tr("shortcuts")}
          </button>
        </footer>
      )}

      {/* Dialogs can show clips too, so none stays up over the lock. */}
      {locked === false && (
        <>
          <ShortcutsDialog tr={tr} open={helpOpen} onOpenChange={setHelpOpen} platform={platform} />
          <SnippetDialog tr={tr} open={snippetOpen} onOpenChange={setSnippetOpen} onSave={saveSnippet} />
          <EditDialog
            tr={tr}
            text={editText}
            loadHtml={editHtmlId ? () => invoke<string | null>("item_html", { id: editHtmlId }) : undefined}
            onClose={() => setEditText(null)}
            onPaste={(text) => void pasteText(text)}
            onCopy={copyText}
            onSaveSnippet={(text) => saveSnippet(text)}
          />
          <LabelDialog
            tr={tr}
            meta={labelItem}
            groups={groups}
            onClose={() => setLabelItem(null)}
            onSave={({ label, abbrev }) => (labelItem ? saveMeta(labelItem, label, abbrev) : Promise.resolve())}
          />
          <AiDialog
            tr={tr}
            lang={lang}
            item={aiItem}
            onClose={() => setAiItem(null)}
            onResult={(text) => {
              setEditHtmlId(null);
              setEditText(text);
            }}
          />
          <ConfirmDialog
            open={confirmMany}
            onOpenChange={setConfirmMany}
            title={fill(tr("delete_n"), { n: markedItems.length })}
            description={tr("delete_n_desc")}
            confirmLabel={tr("delete")}
            cancelLabel={tr("cancel")}
            onConfirm={deleteMarked}
          />
        </>
      )}
      <Toast notice={notice} />
    </div>
  );
}
