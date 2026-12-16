import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type KeyboardEvent, type MouseEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { startDrag } from "@crabnebula/tauri-plugin-drag";
import { listen } from "@tauri-apps/api/event";
import { AnimatePresence, motion, useReducedMotion, type HTMLMotionProps } from "motion/react";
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
import type { Config, DeviceRow, Filter, Item } from "./lib/types";
import { PinGate } from "./lock/PinGate";
import { Settings } from "./settings/Settings";
import { ConfirmDialog } from "./ui/ConfirmDialog";
import { TitleBar } from "./ui/TitleBar";
import { Toast, type Notice } from "./ui/Toast";

/** Rows fetched per page of history. */
const PAGE = 200;

type View = "history" | "settings" | "locked";

export function App() {
  const reduce = useReducedMotion();
  const [items, setItems] = useState<Item[]>([]);
  const [query, setQuery] = useState("");
  // The query the current `items` answer, and whether the last search worked.
  const [resultQuery, setResultQuery] = useState("");
  const [phase, setPhase] = useState<Phase>("loading");
  const [filter, setFilter] = useState<Filter>("all");
  const [favOnly, setFavOnly] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  // How many rows to fetch; grows a page at a time as the list is scrolled.
  const [limit, setLimit] = useState(PAGE);
  const [selected, setSelected] = useState(0);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [tick, setTick] = useState(0);
  const [armPaste, setArmPaste] = useState(false);
  const [pasteBusy, setPasteBusy] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [lang, setLang] = useState<Lang>(loadLang());
  const [theme, setTheme] = useState<Theme>(loadTheme());
  const [deviceCount, setDeviceCount] = useState(0);
  const [paused, setPaused] = useState(false);
  const [snippetOpen, setSnippetOpen] = useState(false);
  const [locked, setLocked] = useState(false);
  const [needsAx, setNeedsAx] = useState(false);
  const [os, setOs] = useState("windows");
  const [source, setSource] = useState("all");
  const [marked, setMarked] = useState<Set<string>>(new Set());
  const [editText, setEditText] = useState<string | null>(null);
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
    if (queryChanged) disarmPaste();
    let alive = true;
    const timer = window.setTimeout(
      async () => {
        try {
          const rows = await invoke<Item[]>("search_items", { query, limit });
          if (!alive) return;
          setItems(rows);
          setResultQuery(query);
          setPhase("ready");
          if (queryChanged) {
            // A new query means "find this", not "keep the row I hovered".
            selectedIdRef.current = null;
            setSelected(0);
          }
        } catch {
          if (!alive) return;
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
  }, [query, tick, limit]);

  const refreshAi = () =>
    invoke<Config>("get_config")
      .then((c) => setAiReady(!!c.ai_base_url?.trim() && !!c.ai_model?.trim()))
      .catch(() => {});

  const refreshDevices = () =>
    invoke<DeviceRow[]>("list_devices").then((d) => setDeviceCount(d.length)).catch(() => {});

  useEffect(() => {
    refreshDevices();
    refreshAi();
    invoke<boolean>("get_paused").then(setPaused).catch(() => {});
    invoke<boolean>("pin_is_set").then(setLocked).catch(() => {});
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
      listen("overlay-shown", () => {
        disarmPaste();
        setQuery("");
        setFilter("all");
        setFavOnly(false);
        setSource("all");
        setLimit(PAGE);
        setMarked(new Set());
        setSelected(0);
        selectedIdRef.current = null;
        setTick((n) => n + 1);
        // Re-lock on every summon when a PIN is configured.
        invoke<boolean>("pin_is_set").then(setLocked).catch(() => {});
        searchRef.current?.focus();
      }),
      listen("overlay-hidden", () => disarmPaste()),
    ];
    return () => uns.forEach((u) => u.then((f) => f()));
  }, []);

  // Source filter options: the apps items came from, then snippet groups.
  const groups = useMemo(() => [...new Set(items.map((it) => it.label).filter(Boolean))].sort(), [items]);
  const sources = useMemo(() => {
    const apps = new Map<string, string>();
    for (const it of items) {
      const name = appName(it.source_app);
      if (name && it.source_app) apps.set(it.source_app, name);
    }
    return [
      { value: "all", label: t(lang, "all_sources") },
      ...[...apps].sort((a, b) => a[1].localeCompare(b[1])).map(([raw, name]) => ({ value: `app:${raw}`, label: name })),
      ...groups.map((g) => ({ value: `group:${g}`, label: `# ${g}` })),
    ];
  }, [items, groups, lang]);

  const visible = useMemo(
    () =>
      items.filter((it) => {
        if (source.startsWith("app:") && it.source_app !== source.slice(4)) return false;
        if (source.startsWith("group:") && it.label !== source.slice(6)) return false;
        if (favOnly && !it.is_favorite) return false;
        if (filter === "sensitive") return it.is_sensitive;
        if (filter !== "all") return it.kind === filter;
        return true;
      }),
    [items, filter, favOnly, source],
  );

  // A new search or filter starts a fresh selection.
  useEffect(() => setMarked(new Set()), [query, filter, favOnly, source]);

  useEffect(() => {
    if (selected >= visible.length) setSelected(Math.max(0, visible.length - 1));
  }, [visible.length, selected]);

  // After a list refetch (e.g. a new clip captured while browsing), keep the
  // user's chosen item selected by id instead of letting the index slide.
  useEffect(() => {
    const id = selectedIdRef.current;
    if (id == null) return;
    const idx = visible.findIndex((v) => v.id === id);
    if (idx >= 0) setSelected(idx);
  }, [visible]);

  function pick(i: number) {
    setSelected(i);
    selectedIdRef.current = visible[i]?.id ?? null;
  }

  // Plain click selects one row; Ctrl/Cmd toggles a row into the selection;
  // Shift selects the range from the anchor.
  function rowClick(i: number, e: MouseEvent) {
    const id = visible[i]?.id;
    if (!id) return;
    pick(i);
    if (e.shiftKey) {
      const [a, b] = [Math.min(anchorRef.current, i), Math.max(anchorRef.current, i)];
      setMarked(new Set(visible.slice(a, b + 1).map((v) => v.id)));
    } else if (e.metaKey || e.ctrlKey) {
      // Read the anchor now: the updater runs later, after it has moved.
      const anchorId = visible[anchorRef.current]?.id;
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

  const markedItems = visible.filter((it) => marked.has(it.id));

  function showNotice(next: Notice | null, ms = 2500) {
    setNotice(next);
    window.clearTimeout(noticeTimer.current);
    if (next) noticeTimer.current = window.setTimeout(() => setNotice(null), ms);
  }
  function flash(text: string) {
    showNotice({ text });
  }

  const resultsReady = phase === "ready" && query === resultQuery;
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
    const it = visible[0];
    void (async () => {
      const shown = await invoke<boolean>("overlay_visible");
      if (suppressArmedPaste.current || !shown) return;
      if (it) void activate(it);
      else flash(tr("empty_search"));
    })();
    // activate/flash close over the render that observed fresh results.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [armPaste, resultsReady, visible]);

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
      showNotice(null);
      setTick((n) => n + 1);
    } catch {
      flash(tr("restore_failed"));
    }
  }
  async function del(id: string) {
    try {
      await invoke("delete_item", { id });
      showNotice({ text: tr("deleted"), actionLabel: tr("undo"), onAction: () => void undoDelete(id) }, 6000);
      setTick((n) => n + 1);
    } catch {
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
    edit: (it) => setEditText(it.plain_text ?? it.preview_text),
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

  const view: View = locked ? "locked" : showSettings ? "settings" : "history";

  function onKeyDown(e: KeyboardEvent) {
    // Dialogs and settings own their keys.
    if (view !== "history" || document.querySelector('[role="dialog"]')) return;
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
      const last = Math.max(visible.length - 1, 0);
      const next = e.key === "ArrowDown" ? Math.min(last, selected + 1) : Math.max(0, selected - 1);
      if (e.shiftKey && visible[next]) {
        // Shift+arrows grow the selection from the current row.
        const from = visible[selected]?.id;
        setMarked((prev) => new Set([...prev, ...(from ? [from] : []), visible[next].id]));
      }
      pick(next);
    } else if (mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "c") {
      // Copying selected search text stays a normal copy.
      const field = searchRef.current;
      if (inSearch && field && (field.selectionEnd ?? 0) > (field.selectionStart ?? 0)) return;
      e.preventDefault();
      const it = visible[selected];
      if (it) void copyOnly(it);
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
      const it = visible[selected];
      if (it) void activate(it, e.shiftKey);
    } else if (e.key === "Escape") {
      e.preventDefault();
      disarmPaste();
      // Clear what's there first; close only when nothing is left to clear.
      if (marked.size > 0) setMarked(new Set());
      else if ((searchRef.current?.value ?? "").length > 0) setQuery("");
      else void invoke("hide_overlay");
    } else if (mod && e.key.toLowerCase() === "e") {
      const it = visible[selected];
      if (it && (it.kind === "text" || it.kind === "url")) {
        e.preventDefault();
        actions.edit(it);
      }
    } else if (mod && e.key >= "1" && e.key <= "9") {
      e.preventDefault();
      if (!resultsReady) return;
      const it = visible[Number(e.key) - 1];
      if (it) void activate(it);
    } else if ((e.key === "Delete" || e.key === "Backspace") && mod) {
      // Ctrl/Cmd+Backspace deletes a word in the search box. It only deletes
      // the selected clip when that box is empty.
      if (inSearch && (searchRef.current?.value ?? "").length > 0) return;
      e.preventDefault();
      const it = visible[selected];
      if (it) void del(it.id);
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
        count={phase === "loading" && items.length === 0 ? null : visible.length}
        paused={paused}
        deviceCount={deviceCount}
        theme={theme}
        locked={locked}
        inSettings={showSettings}
        onHome={() => void leaveSettings()}
        onToggleTheme={toggleTheme}
        onToggleSettings={() => (showSettings ? void leaveSettings() : setShowSettings(true))}
        onClose={() => {
          disarmPaste();
          void invoke("hide_overlay");
        }}
      />

      <AnimatePresence mode="wait" initial={false}>
        <motion.div key={view} className="view" {...viewMotion}>
          {view === "locked" ? (
            <PinGate tr={tr} onUnlock={() => setLocked(false)} />
          ) : view === "settings" ? (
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
              items={visible}
              selected={selected}
              marked={marked}
              phase={phase}
              resultsReady={resultsReady}
              pasteBusy={pasteBusy}
              query={query}
              filter={filter}
              favOnly={favOnly}
              source={source}
              sources={sources}
              platform={platform}
              searchRef={searchRef}
              hasMore={hasMore}
              onQuery={(q) => {
                setArmPaste(false);
                setQuery(q);
                setLimit(PAGE);
              }}
              onClearSearch={clearSearch}
              onRetry={() => setTick((n) => n + 1)}
              onFilter={(f) => {
                setFilter(f);
                selectedIdRef.current = null;
                setSelected(0);
              }}
              onFavOnly={(on) => {
                setFavOnly(on);
                selectedIdRef.current = null;
                setSelected(0);
              }}
              onSource={setSource}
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
          <span className="hintExtra">
            <Kbd keys={["up", "down"]} size="sm" platform={platform} /> {tr("hint_move")}
          </span>
          <span>
            <Kbd keys="enter" size="sm" platform={platform} /> {tr("hint_paste")}
          </span>
          <span className="hintExtra">
            <Kbd keys={["shift", "enter"]} size="sm" platform={platform} /> {tr("hint_plain")}
          </span>
          <span className="hintExtra">
            <Kbd keys="mod" size="sm" platform={platform} />
            <Kbd size="sm">1–9</Kbd> {tr("hint_quick")}
          </span>
          <span>
            <Kbd keys="esc" size="sm" platform={platform} /> {tr("hint_close")}
          </span>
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

      <ShortcutsDialog tr={tr} open={helpOpen} onOpenChange={setHelpOpen} platform={platform} />
      <SnippetDialog tr={tr} open={snippetOpen} onOpenChange={setSnippetOpen} onSave={saveSnippet} />
      <EditDialog
        tr={tr}
        text={editText}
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
      <AiDialog tr={tr} lang={lang} item={aiItem} onClose={() => setAiItem(null)} onResult={setEditText} />
      <ConfirmDialog
        open={confirmMany}
        onOpenChange={setConfirmMany}
        title={fill(tr("delete_n"), { n: markedItems.length })}
        description={tr("delete_n_desc")}
        confirmLabel={tr("delete")}
        cancelLabel={tr("cancel")}
        onConfirm={deleteMarked}
      />
      <Toast notice={notice} />
    </div>
  );
}
