import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getVersion } from "@tauri-apps/api/app";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import { Lang, loadLang, saveLang, t, tf, Key } from "./i18n";
import {
  Settings as SettingsIcon,
  Sun,
  Moon,
  Minus,
  X,
  Type,
  Link2,
  Image as ImageIcon,
  Files,
  Lock,
  Star,
  Pin,
  Plus,
  Trash2,
  CornerDownLeft,
  RefreshCw,
  Pause as PauseIcon,
} from "lucide-react";

interface Item {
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

type Filter = "all" | "text" | "url" | "image" | "files" | "favorite" | "key" | "password";
type Theme = "light" | "dark";
type Phase = "loading" | "ready" | "error";
type Notice = { text: string; actionLabel?: string; onAction?: () => void };
interface PasteOutcome {
  pasted: boolean;
  plain: boolean;
  fallback: boolean;
}

function canPastePlain(it: Item): boolean {
  const text = it.plain_text?.trim() ?? "";
  if (!text) return false;
  return it.has_html || it.kind === "files" || it.kind === "image";
}

interface Config {
  hotkey: string | null;
  excluded_apps: string[];
  max_items: number | null;
  retention_days: number | null;
}

interface DeviceRow {
  recipient: string;
  name: string;
  endpoint_id: string;
  added_at: number;
}
interface SyncInfo {
  name: string;
  recipient: string;
  epoch: number;
}
interface PairingInfo {
  code: string;
  token: string;
}

function KindIcon({ kind }: { kind: Item["kind"] }) {
  const p = { size: 15, className: "kicon" };
  if (kind === "url") return <Link2 {...p} />;
  if (kind === "image") return <ImageIcon {...p} />;
  if (kind === "files") return <Files {...p} />;
  return <Type {...p} />;
}

function MovoMark({ size = 24 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 120 120" className="mark" data-tauri-drag-region>
      <rect x="10" y="12" width="76" height="88" rx="16" fill="#e7b8a8" />
      <rect x="34" y="30" width="76" height="88" rx="16" fill="#c96442" />
    </svg>
  );
}

function relTime(ms: number, now: number): string {
  const s = Math.max(0, Math.floor((now - ms) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(1)} ${units[i]}`;
}

// Same mapping as HistoryScope::from_filter. The server applies it before the
// row limit; this only hides rows left over from the previous result page.
function matchesFilter(it: Item, filter: Filter): boolean {
  if (filter === "favorite") return it.is_favorite;
  if (filter === "key" || filter === "password") return it.secret_kind === filter;
  if (filter === "all") return true;
  return it.kind === filter;
}

function loadTheme(): Theme {
  const v = localStorage.getItem("movo-theme");
  if (v === "light" || v === "dark") return v;
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}
function applyTheme(theme: Theme) {
  document.documentElement.setAttribute("data-theme", theme);
}

// Build a Tauri accelerator from a keydown. `CommandOrControl` maps to ⌘/Ctrl
// per OS on the Rust side. Requires a modifier + a letter/digit/F-key.
function accelFromEvent(e: React.KeyboardEvent): string | null {
  const k = e.key;
  if (["Control", "Meta", "Alt", "Shift"].includes(k)) return null;
  const mods: string[] = [];
  if (e.metaKey || e.ctrlKey) mods.push("CommandOrControl");
  if (e.altKey) mods.push("Alt");
  if (e.shiftKey) mods.push("Shift");
  if (mods.length === 0) return null;
  let key: string;
  if (k.length === 1) key = k.toUpperCase();
  else if (/^F\d{1,2}$/.test(k)) key = k;
  else if (k === " ") key = "Space";
  else if (k.startsWith("Arrow")) key = k.slice(5);
  else return null;
  return [...mods, key].join("+");
}

function prettyAccel(accel: string, os: string): string {
  const mac = os === "macos";
  const parts = accel.split("+").map((p) => {
    if (p === "CommandOrControl") return mac ? "⌘" : "Ctrl";
    if (p === "Alt") return mac ? "⌥" : "Alt";
    if (p === "Shift") return mac ? "⇧" : "Shift";
    return p;
  });
  return parts.join(mac ? " " : " + ");
}

export function App() {
  const [items, setItems] = useState<Item[]>([]);
  const [truncated, setTruncated] = useState(false);
  const [query, setQuery] = useState("");
  const [resultQuery, setResultQuery] = useState("");
  const [resultFilter, setResultFilter] = useState<Filter>("all");
  const [phase, setPhase] = useState<Phase>("loading");
  const [filter, setFilter] = useState<Filter>("all");
  const [selected, setSelected] = useState(0);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [tick, setTick] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const [armPaste, setArmPaste] = useState(false);
  const armPlain = useRef(false);
  const [pasteBusy, setPasteBusy] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [lang, setLang] = useState<Lang>(loadLang());
  const [theme, setTheme] = useState<Theme>(loadTheme());
  const [deviceCount, setDeviceCount] = useState(0);
  const [paused, setPaused] = useState(false);
  const [draft, setDraft] = useState<string | null>(null);
  const [locked, setLocked] = useState(false);
  const [needsAx, setNeedsAx] = useState(false);
  const [os, setOs] = useState("windows");
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  // Last item the user explicitly selected, by id — lets selection survive a
  // background re-capture reordering the list instead of jumping. Cleared when
  // the query or filter changes, so Enter pastes the new first match.
  const selectedIdRef = useRef<string | null>(null);
  const queryRef = useRef(query);
  const filterRef = useRef(filter);
  const pasting = useRef(false);
  // Set when the overlay is dismissed or the query changes, so a search that
  // finishes afterwards cannot paste into the app that just took focus.
  const suppressArmedPaste = useRef(false);
  const noticeTimer = useRef<number | null>(null);
  const flushSettings = useRef<(() => Promise<void>) | null>(null);
  const tr = (k: Key) => t(lang, k);

  useEffect(() => applyTheme(theme), [theme]);
  useEffect(() => {
    document.documentElement.lang = lang === "zh" ? "zh-CN" : "en";
  }, [lang]);
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);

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
    const filterChanged = filterRef.current !== filter;
    queryRef.current = query;
    filterRef.current = filter;
    if (queryChanged || filterChanged) disarmPaste();
    let alive = true;
    const timer = window.setTimeout(async () => {
      try {
        const page = await invoke<{ items: Item[]; truncated: boolean }>("search_items", {
          query,
          limit: 200,
          filter,
        });
        if (!alive) return;
        setItems(page.items);
        setTruncated(page.truncated);
        setResultQuery(query);
        setResultFilter(filter);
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
    }, queryChanged ? 120 : 0);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [query, filter, tick]);

  const refreshDevices = () =>
    invoke<DeviceRow[]>("list_devices").then((d) => setDeviceCount(d.length)).catch(() => {});

  useEffect(() => {
    refreshDevices();
    invoke<boolean>("get_paused").then(setPaused).catch(() => {});
    invoke<boolean>("pin_is_set").then(setLocked).catch(() => {});
    invoke<string>("platform").then(setOs).catch(() => {});
    const uns = [
      listen("clip-added", () => setTick((n) => n + 1)),
      listen("device-paired", refreshDevices),
      listen<boolean>("capture-paused", (e) => setPaused(e.payload)),
      listen("overlay-shown", () => {
        disarmPaste();
        setQuery("");
        setFilter("all");
        setSelected(0);
        selectedIdRef.current = null;
        setTick((n) => n + 1);
        // Re-lock on every summon when a PIN is configured.
        invoke<boolean>("pin_is_set").then(setLocked).catch(() => {});
        // The hotkey exists to paste. Flush a half-edited limit, then leave
        // settings so Enter is not swallowed by that screen.
        void (async () => {
          try {
            await flushSettings.current?.();
          } catch {
            return;
          }
          setShowSettings(false);
          searchRef.current?.focus();
        })();
      }),
      listen("overlay-hidden", () => disarmPaste()),
    ];
    return () => uns.forEach((u) => u.then((f) => f()));
  }, []);

  const visible = useMemo(
    () => items.filter((it) => matchesFilter(it, filter)),
    [items, filter],
  );

  useEffect(() => {
    if (selected >= visible.length) setSelected(Math.max(0, visible.length - 1));
  }, [visible.length, selected]);

  // After a list refetch (e.g. a new clip captured while browsing), keep the
  // user's chosen item selected by id instead of letting the index slide.
  // When that item leaves the list, remember the row that took its place so
  // the next capture cannot move the highlight onto a different clip.
  useEffect(() => {
    const id = selectedIdRef.current;
    if (id == null) return;
    const idx = visible.findIndex((v) => v.id === id);
    if (idx >= 0) {
      if (idx !== selected) setSelected(idx);
      return;
    }
    const next = visible.length === 0 ? 0 : Math.min(selected, visible.length - 1);
    selectedIdRef.current = visible[next]?.id ?? null;
    if (visible.length > 0 && next !== selected) setSelected(next);
  }, [visible, selected]);

  // Move selection and remember which item it is (survives reorders).
  function pick(i: number) {
    setSelected(i);
    selectedIdRef.current = visible[i]?.id ?? null;
  }

  function showNotice(next: Notice | null, ms = 2500) {
    setNotice(next);
    if (noticeTimer.current) window.clearTimeout(noticeTimer.current);
    if (next) noticeTimer.current = window.setTimeout(() => setNotice(null), ms);
  }
  function flash(msg: string) {
    showNotice({ text: msg });
  }

  const resultsReady = phase === "ready" && query === resultQuery && filter === resultFilter;

  function disarmPaste() {
    suppressArmedPaste.current = true;
    armPlain.current = false;
    setArmPaste(false);
  }

  useEffect(() => {
    if (!armPaste || !resultsReady || suppressArmedPaste.current) return;
    setArmPaste(false);
    const it = visible[0];
    // Visibility is checked after the await so a hide that landed while search
    // was in flight still wins. activate's own guard collapses a strict-mode
    // double run into one paste.
    void (async () => {
      const shown = await invoke<boolean>("overlay_visible");
      if (suppressArmedPaste.current || !shown) return;
      if (it) void activate(it, armPlain.current);
    })();
    // activate/flash close over the render that observed fresh results.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [armPaste, resultsReady, visible]);

  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [selected, visible]);

  async function activate(it: Item, plain = false) {
    if (pasting.current) return;
    pasting.current = true;
    setPasteBusy(true);
    try {
      const result = await invoke<PasteOutcome>("paste_item", { id: it.id, plain });
      if (result.fallback) {
        flash(tr(result.pasted ? "paste_plain_fallback" : "paste_plain_manual"));
      } else if (!result.pasted) {
        flash(tr(plain ? "paste_plain_manual" : "paste_manual"));
        // On macOS auto-paste needs Accessibility permission; guide the user.
        // The command returns true off macOS, so this never fires elsewhere.
        const trusted = await invoke<boolean>("accessibility_trusted");
        if (!trusted) setNeedsAx(true);
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      flash(msg.includes("no plain") ? tr("paste_plain_none") : tr("paste_failed"));
    } finally {
      pasting.current = false;
      setPasteBusy(false);
    }
  }
  async function copyOnly(it: Item) {
    try {
      await invoke("copy_item", { id: it.id });
      flash(tr("copied"));
    } catch {
      flash(tr("copy_failed"));
    }
  }
  async function undoDelete(id: string) {
    try {
      const ok = await invoke<boolean>("restore_item", { id });
      if (!ok) {
        flash(tr("restore_failed"));
        return;
      }
      showNotice(null);
      setTick((n) => n + 1);
    } catch {
      flash(tr("restore_failed"));
    }
  }
  async function del(id: string) {
    try {
      await invoke("delete_item", { id });
      showNotice(
        { text: tr("deleted"), actionLabel: tr("undo"), onAction: () => void undoDelete(id) },
        6000,
      );
      setTick((n) => n + 1);
    } catch {
      flash(tr("delete_failed"));
    }
  }
  async function star(id: string) {
    try {
      await invoke("toggle_favorite", { id });
      setTick((n) => n + 1);
    } catch {
      flash(tr("action_failed"));
    }
  }
  async function pin(id: string) {
    try {
      await invoke("toggle_pin", { id });
      setTick((n) => n + 1);
    } catch {
      flash(tr("action_failed"));
    }
  }
  async function saveSnippet() {
    const text = (draft ?? "").trim();
    if (!text) return setDraft(null);
    try {
      await invoke("add_snippet", { text });
      setDraft(null);
      setTick((n) => n + 1);
    } catch {
      flash(tr("snippet_failed"));
    }
  }

  async function leaveSettings() {
    try {
      await flushSettings.current?.();
    } catch {
      return;
    }
    setShowSettings(false);
  }

  function toggleTheme() {
    const next: Theme = theme === "dark" ? "light" : "dark";
    setTheme(next);
    localStorage.setItem("movo-theme", next);
  }
  function changeLang(next: Lang) {
    setLang(next);
    saveLang(next);
  }

  function onKeyDown(e: React.KeyboardEvent) {
    if (locked) return;
    if (showSettings) return;
    const target = e.target;
    const inSearch = target === searchRef.current;
    // List shortcuts belong to the search box. Fields and buttons keep their
    // own Enter / Backspace — otherwise a newline in a snippet, unlocking the
    // PIN, or activating 粘贴 would also paste into the previous app.
    if (
      target instanceof HTMLElement &&
      target.closest("textarea, select, button, input") &&
      !inSearch
    ) {
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      pick(Math.min(Math.max(visible.length - 1, 0), selected + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      pick(Math.max(0, selected - 1));
    } else if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "c") {
      if (inSearch) {
        const field = searchRef.current;
        const start = field?.selectionStart ?? 0;
        const end = field?.selectionEnd ?? 0;
        if (field && end > start) return;
      }
      e.preventDefault();
      const it = visible[selected];
      if (it) void copyOnly(it);
    } else if (e.key === "Enter") {
      e.preventDefault();
      const plain = e.shiftKey;
      if (!resultsReady) {
        armPlain.current = plain;
        suppressArmedPaste.current = false;
        setArmPaste(true);
        return;
      }
      const it = visible[selected];
      if (it) void activate(it, plain);
    } else if (e.key === "Escape") {
      e.preventDefault();
      disarmPaste();
      // A miss is the common case. Clear it and stay open; close only when
      // there is nothing left to clear.
      if ((searchRef.current?.value ?? "").length > 0) {
        setQuery("");
        return;
      }
      void invoke("hide_overlay");
    } else if ((e.metaKey || e.ctrlKey) && e.key >= "1" && e.key <= "9") {
      e.preventDefault();
      if (!resultsReady) return;
      const it = visible[Number(e.key) - 1];
      if (it) void activate(it, false);
    } else if ((e.key === "Delete" || e.key === "Backspace") && (e.metaKey || e.ctrlKey)) {
      // Ctrl/Cmd+Backspace deletes a word in the search box. Only treat it as
      // "delete the selected clip" when that box is empty.
      if (inSearch && (searchRef.current?.value ?? "").length > 0) return;
      e.preventDefault();
      const it = visible[selected];
      if (it) void del(it.id);
    }
  }

  const filters: Filter[] = ["all", "text", "url", "image", "files", "favorite", "key", "password"];
  const filterLabel: Record<Filter, Key> = {
    all: "filter_all",
    text: "filter_text",
    url: "filter_url",
    image: "filter_image",
    files: "filter_files",
    favorite: "filter_favorite",
    key: "filter_key",
    password: "filter_password",
  };

  return (
    <div className="app" onKeyDown={onKeyDown}>
      <header className="titlebar" data-tauri-drag-region>
          <button
            type="button"
            className="home-btn"
            onMouseDown={(e) => {
              if (showSettings) e.preventDefault();
            }}
            onClick={() => {
              if (showSettings) void leaveSettings();
            }}
          aria-label={tr("tray_show")}
          title={tr("tray_show")}
        >
          <MovoMark size={24} />
          <span className="brand">Movo</span>
        </button>
        <span className="count" data-tauri-drag-region>
          {phase === "loading" && items.length === 0
            ? ""
            : `${visible.length}${resultsReady && truncated ? "+" : ""} ${tr("items")}`}
        </span>
        {paused && (
          <span className="pause-badge" title={tr("paused")} data-tauri-drag-region>
            <PauseIcon size={12} /> {tr("paused")}
          </span>
        )}
        {deviceCount > 0 && (
          <span className="sync-badge" title={`${deviceCount} ${tr("nav_devices")}`} data-tauri-drag-region>
            <RefreshCw size={12} /> {deviceCount}
          </span>
        )}
        <div className="win-controls">
          <button type="button" className="tbtn" aria-label={tr("theme")} title={tr("theme")} onClick={toggleTheme}>
            {theme === "dark" ? <Moon size={17} /> : <Sun size={17} />}
          </button>
          {!locked && (
            <button
              type="button"
              className="tbtn"
              aria-label={tr("settings")}
              aria-pressed={showSettings}
              title={tr("settings")}
              onMouseDown={(e) => {
                if (showSettings) e.preventDefault();
              }}
              onClick={() => {
                if (showSettings) void leaveSettings();
                else setShowSettings(true);
              }}
            >
              <SettingsIcon size={17} />
            </button>
          )}
          <button type="button" className="tbtn" aria-label={tr("minimize")} title={tr("minimize")} onClick={() => invoke("minimize_window")}>
            <Minus size={17} />
          </button>
          <button
            type="button"
            className="tbtn close"
            aria-label={tr("close")}
            title={tr("close")}
            onClick={() => {
              disarmPaste();
              void invoke("hide_overlay");
            }}
          >
            <X size={17} />
          </button>
        </div>
      </header>

      {locked ? (
        <PinGate tr={tr} onUnlock={() => setLocked(false)} />
      ) : showSettings ? (
        <Settings
          tr={tr}
          lang={lang}
          onLang={changeLang}
          onClose={() => void leaveSettings()}
          onBindFlush={(fn) => {
            flushSettings.current = fn;
          }}
          flash={flash}
          refresh={() => setTick((n) => n + 1)}
        />
      ) : (
        <div className="body">
          <div className={phase !== "error" && visible[selected] ? "left" : "left solo"}>
            <div className="search-row">
              <input
                ref={searchRef}
                className="search"
                role="combobox"
                aria-autocomplete="list"
                aria-expanded={resultsReady}
                aria-controls="history-list"
                aria-activedescendant={visible[selected] ? `clip-${visible[selected].id}` : undefined}
                aria-label={tr("search")}
                autoFocus
                placeholder={tr("search")}
                value={query}
                onChange={(e) => {
                  setArmPaste(false);
                  setQuery(e.target.value);
                }}
              />
              {query.length > 0 && (
                <button
                  type="button"
                  className="search-clear"
                  aria-label={tr("clear_search")}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    disarmPaste();
                    setQuery("");
                    searchRef.current?.focus();
                  }}
                >
                  <X size={14} />
                </button>
              )}
            </div>
            <div className="filters" role="toolbar" aria-label={tr("nav_history")}>
              <div className="filter-scroll">
                {filters.map((f) => (
                  <button
                    type="button"
                    key={f}
                    className={filter === f ? "chip active" : "chip"}
                    aria-pressed={filter === f}
                    onClick={(e) => {
                      disarmPaste();
                      setFilter(f);
                      selectedIdRef.current = null;
                      setSelected(0);
                      e.currentTarget.scrollIntoView({ inline: "nearest", block: "nearest" });
                    }}
                  >
                    {tr(filterLabel[f])}
                  </button>
                ))}
              </div>
              <button
                type="button"
                className="chip snippet-add"
                aria-label={tr("new_snippet")}
                title={tr("new_snippet")}
                aria-pressed={draft !== null}
                onClick={() => setDraft(draft === null ? "" : null)}
              >
                <Plus size={14} />
              </button>
            </div>
            {draft !== null && (
              <div className="compose">
                <textarea
                  className="compose-input"
                  aria-label={tr("new_snippet")}
                  autoFocus
                  placeholder={tr("snippet_placeholder")}
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") {
                      e.stopPropagation();
                      setDraft(null);
                    }
                    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                      e.preventDefault();
                      void saveSnippet();
                    }
                  }}
                />
                <div className="compose-actions">
                  <button
                    type="button"
                    className="chip active"
                    aria-keyshortcuts="Control+Enter Meta+Enter"
                    onClick={() => void saveSnippet()}
                  >
                    {tr("save")}
                    <kbd>{os === "macos" ? "⌘" : "Ctrl"}+↵</kbd>
                  </button>
                  <button type="button" className="chip" onClick={() => setDraft(null)}>{tr("cancel")}</button>
                </div>
              </div>
            )}
            <ul
              id="history-list"
              ref={listRef}
              className={resultsReady ? "list" : "list is-stale"}
              role="listbox"
              aria-label={tr("nav_history")}
              aria-busy={!resultsReady && phase !== "error"}
            >
              {phase === "error" && (
                <li className="empty" role="alert">
                  <span>{tr("search_failed")}</span>
                  <button type="button" className="chip" onClick={() => setTick((n) => n + 1)}>
                    {tr("retry")}
                  </button>
                </li>
              )}
              {phase === "loading" && items.length === 0 && (
                <li className="empty" role="status">{tr("loading")}</li>
              )}
              {phase === "ready" && visible.length === 0 && (
                <li className="empty" role="status">
                  {resultsReady
                    ? query.trim()
                      ? tr("empty_search")
                      : filter !== "all"
                        ? tr("empty_filter")
                        : tr("empty")
                    : tr("loading")}
                </li>
              )}
              {phase !== "error" &&
                visible.map((it, i) => {
                  const kindKey: Key =
                    it.kind === "url"
                      ? "kind_url"
                      : it.kind === "image"
                        ? "kind_image"
                        : it.kind === "files"
                          ? "kind_files"
                          : "kind_text";
                  const label = [
                    it.preview_text,
                    it.kind === "image" && it.plain_text && it.plain_text !== it.preview_text
                      ? it.plain_text
                      : "",
                    tr(kindKey),
                    it.is_pinned ? tr("pin") : "",
                    it.is_favorite ? tr("favorite") : "",
                    it.is_sensitive ? tr("sensitive") : "",
                  ]
                    .filter(Boolean)
                    .join(", ");
                  return (
                    <li
                      key={it.id}
                      id={`clip-${it.id}`}
                      role="option"
                      aria-selected={i === selected}
                      aria-label={label}
                      className={i === selected ? "row selected" : "row"}
                      onClick={() => pick(i)}
                      onDoubleClick={() => void activate(it, false)}
                    >
                      <span className={i < 9 ? "idx hot" : "idx"}>{i + 1}</span>
                      <span className="kind">
                        {it.is_sensitive ? <Lock size={15} className="kicon" /> : <KindIcon kind={it.kind} />}
                      </span>
                      {it.has_image ? (
                        <span className="preview preview-img">
                          <RowThumb id={it.id} />
                          <span className="preview-caption">
                            {(it.kind === "image" && it.plain_text) || it.preview_text || tr(kindKey)}
                          </span>
                        </span>
                      ) : (
                        <span className="preview">{it.preview_text}</span>
                      )}
                      {it.is_pinned && <Pin size={12} className="pin-dot" aria-hidden />}
                      <span className="meta">{relTime(it.updated_at, now)}</span>
                    </li>
                  );
                })}
            </ul>
            {resultsReady && truncated && (
              <p className="more" role="status">
                {tf(lang, query.trim() ? "more_search" : "more_history", { n: 200 })}
              </p>
            )}
          </div>
          {phase !== "error" && visible[selected] && (
            <div className="right">
              <Detail
                item={visible[selected]}
                now={now}
                pasteBusy={pasteBusy}
                copyShortcut={os === "macos" ? "⌘C" : "Ctrl+C"}
                tr={tr}
                onPaste={activate}
                onCopy={copyOnly}
                onStar={star}
                onPin={pin}
                onDelete={del}
              />
            </div>
          )}
        </div>
      )}

      {needsAx && (
        <div className="ax-banner">
          <span>{tr("ax_needed")}</span>
          <button type="button"
            className="chip active"
            onClick={() => {
              invoke("open_accessibility_settings");
              setNeedsAx(false);
            }}
          >
            {tr("ax_open")}
          </button>
          <button type="button" className="chip" onClick={() => setNeedsAx(false)}>{tr("close")}</button>
        </div>
      )}
      {notice && (
        <div className="notice" role="status">
          <span>{notice.text}</span>
          {notice.actionLabel && notice.onAction && (
            <button type="button" className="chip" onClick={notice.onAction}>
              {notice.actionLabel}
            </button>
          )}
        </div>
      )}
      {!showSettings && !locked && (
        <footer className="hints">
          <span><kbd>↑↓</kbd> {tr("hint_move")}</span>
          <span><kbd>↵</kbd> {tr("hint_paste")}</span>
          <span><kbd>{os === "macos" ? "⌘" : "Ctrl"} 1-9</kbd> {tr("hint_quick")}</span>
          <span><kbd>Esc</kbd> {query ? tr("hint_clear") : tr("hint_close")}</span>
        </footer>
      )}
    </div>
  );
}

// Detail pane (right column): full content of the selected item + actions.
function Detail({
  item,
  now,
  pasteBusy,
  copyShortcut,
  tr,
  onPaste,
  onCopy,
  onStar,
  onPin,
  onDelete,
}: {
  item: Item | undefined;
  now: number;
  pasteBusy: boolean;
  copyShortcut: string;
  tr: (k: Key) => string;
  onPaste: (it: Item, plain?: boolean) => void;
  onCopy: (it: Item) => void;
  onStar: (id: string) => void;
  onPin: (id: string) => void;
  onDelete: (id: string) => void;
}) {
  if (!item) return null;
  const kindKey: Key =
    item.kind === "url"
      ? "kind_url"
      : item.kind === "image"
        ? "kind_image"
        : item.kind === "files"
          ? "kind_files"
          : "kind_text";
  return (
    <div className="detail">
      <div className="detail-meta">
        <span>{tr(kindKey)}</span>
        {item.source_app && <span>· {item.source_app}</span>}
        {!item.has_image && (
          <span>· {(item.plain_text ?? item.preview_text).length} {tr("chars")}</span>
        )}
        {item.has_html && <span className="meta-rich">· {tr("rich_text")}</span>}
        <span>· {relTime(item.updated_at, now)}</span>
        {item.is_sensitive && (
          <span className="meta-sensitive">
            · <Lock size={12} /> {tr("sensitive")}
          </span>
        )}
      </div>
      <div className="detail-actions">
        <button type="button" className="chip active" disabled={pasteBusy} onClick={() => onPaste(item, false)}>
          <CornerDownLeft size={15} /> {tr("hint_paste")}
        </button>
        {canPastePlain(item) && (
          <button
            type="button"
            className="chip"
            disabled={pasteBusy}
            aria-keyshortcuts="Shift+Enter"
            onClick={() => onPaste(item, true)}
          >
            {tr("paste_plain")}
            <kbd>Shift+↵</kbd>
          </button>
        )}
        <button
          type="button"
          className="chip"
          aria-keyshortcuts="Control+C Meta+C"
          onClick={() => onCopy(item)}
        >
          {tr("copy")}
          <kbd>{copyShortcut}</kbd>
        </button>
        <button
          type="button"
          className="chip"
          aria-pressed={item.is_favorite}
          onClick={() => onStar(item.id)}
        >
          <Star size={15} fill={item.is_favorite ? "currentColor" : "none"} /> {tr("favorite")}
        </button>
        <button
          type="button"
          className={item.is_pinned ? "chip active" : "chip"}
          aria-pressed={item.is_pinned}
          onClick={() => onPin(item.id)}
        >
          <Pin size={15} fill={item.is_pinned ? "currentColor" : "none"} /> {tr("pin")}
        </button>
        <button type="button" className="chip" onClick={() => onDelete(item.id)}>
          <Trash2 size={15} /> {tr("delete")}
        </button>
      </div>
      <div className="detail-body">
        {item.has_image ? (
          <>
            <ImagePreview id={item.id} alt={item.plain_text || item.preview_text || tr("kind_image")} />
            {item.plain_text && <p className="ocr-text">{item.plain_text}</p>}
          </>
        ) : item.kind === "files" ? (
          <ul className="file-list">
            {(item.plain_text ?? "").split("\n").map((path, i) => (
              <li key={i}>
                <Files size={13} /> {path}
              </li>
            ))}
          </ul>
        ) : (
          item.plain_text || item.preview_text
        )}
      </div>
    </div>
  );
}

// App-lock screen: shown instead of history when a PIN is set and the overlay
// has just been summoned. Unlocks the current session only (re-locks on next
// summon). The PIN gates the UI; the local DB is plaintext by design.
function PinGate({ tr, onUnlock }: { tr: (k: Key) => string; onUnlock: () => void }) {
  const [pin, setPin] = useState("");
  const [err, setErr] = useState(false);
  async function submit() {
    const ok = await invoke<boolean>("verify_pin", { pin });
    if (ok) onUnlock();
    else {
      setErr(true);
      setPin("");
    }
  }
  return (
    <div className="pin-gate">
      <Lock size={30} className="pin-lock" />
      <div className="pin-title">{tr("app_locked")}</div>
      <input
        className={err ? "pin-input err" : "pin-input"}
        type="password"
        inputMode="numeric"
        autoFocus
        aria-label={tr("pin_enter")}
        aria-invalid={err}
        placeholder={tr("pin_enter")}
        value={pin}
        onChange={(e) => {
          setPin(e.target.value);
          setErr(false);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") submit();
        }}
      />
      {err && (
        <div className="pin-err" role="alert">
          {tr("pin_wrong")}
        </div>
      )}
      <button type="button" className="chip active" onClick={submit}>
        {tr("unlock")}
      </button>
    </div>
  );
}

// Auto-update row: check GitHub Releases for a newer build and install it.
// Endpoint + signing pubkey are configured in tauri.conf.json; a placeholder
// endpoint just makes check() fail, which surfaces as an error flash.
function UpdateRow({ tr, flash }: { tr: (k: Key) => string; flash: (m: string) => void }) {
  const [status, setStatus] = useState<"idle" | "checking" | "available" | "none" | "installing">("idle");
  const [ver, setVer] = useState("");
  const updateRef = useRef<Update | null>(null);

  useEffect(() => {
    getVersion().then(setVer).catch(() => {});
  }, []);

  function updateFailure(e: unknown): string {
    const raw = e instanceof Error ? e.message : typeof e === "string" ? e : "";
    if (!raw || /sign|pubkey|minisign|unsigned/i.test(raw)) return tr("update_unsigned");
    return `${tr("update_error")}: ${raw}`;
  }
  async function doCheck() {
    setStatus("checking");
    try {
      const upd = await check();
      if (upd) {
        updateRef.current = upd;
        setStatus("available");
      } else {
        setStatus("none");
      }
    } catch (e) {
      setStatus("idle");
      flash(updateFailure(e));
    }
  }
  async function doInstall() {
    const upd = updateRef.current;
    if (!upd) return;
    setStatus("installing");
    try {
      await upd.downloadAndInstall();
      await relaunch();
    } catch (e) {
      setStatus("available");
      flash(updateFailure(e));
    }
  }

  const desc =
    status === "available"
      ? `${tr("update_available")} ${updateRef.current?.version ?? ""}`
      : status === "none"
        ? tr("update_uptodate")
        : ver
          ? `v${ver}`
          : "";
  return (
    <div className="set-row">
      <div className="set-row-label">
        <span className="set-row-title">{tr("updates")}</span>
        {desc && <span className="set-row-desc">{desc}</span>}
        <span className="set-row-desc">{tr("update_unsigned")}</span>
      </div>
      <div className="set-row-ctl">
        {status === "available" ? (
          <button type="button" className="chip active" onClick={doInstall}>{tr("update_install")}</button>
        ) : (
          <button type="button"
            className="chip"
            disabled={status === "checking" || status === "installing"}
            onClick={doCheck}
          >
            {status === "checking"
              ? tr("update_checking")
              : status === "installing"
                ? tr("update_installing")
                : tr("update_check")}
          </button>
        )}
      </div>
    </div>
  );
}

function Settings({
  tr,
  lang,
  onLang,
  onClose,
  onBindFlush,
  flash,
  refresh,
}: {
  tr: (k: Key) => string;
  lang: Lang;
  onLang: (l: Lang) => void;
  onClose: () => void;
  onBindFlush: (fn: (() => Promise<void>) | null) => void;
  flash: (m: string) => void;
  refresh: () => void;
}) {
  const [hotkey, setHotkey] = useState("");
  const [activeHotkey, setActiveHotkey] = useState<string | null>(null);
  const [hotkeyOk, setHotkeyOk] = useState(true);
  const [apps, setApps] = useState<string[]>([]);
  const [newApp, setNewApp] = useState("");
  const [maxItems, setMaxItems] = useState("");
  const [retentionDays, setRetentionDays] = useState("");
  const [confirmClear, setConfirmClear] = useState(false);
  const [confirmAll, setConfirmAll] = useState(false);
  const [clearDays, setClearDays] = useState("7");
  const [confirmBefore, setConfirmBefore] = useState(false);
  const [autostart, setAutostart] = useState(false);
  const [paused, setPaused] = useState(false);
  const [pinSet, setPinSet] = useState(false);
  const [pinDraft, setPinDraft] = useState<string | null>(null);
  const [dbSize, setDbSize] = useState<number | null>(null);
  const [cat, setCat] = useState<"general" | "history" | "devices">("general");
  const [os, setOs] = useState("windows");
  const [recording, setRecording] = useState(false);
  const limitsDirty = useRef(false);
  const committedLimits = useRef<{ max_items: number | null; retention_days: number | null }>({
    max_items: null,
    retention_days: null,
  });
  const hotkeyRef = useRef("");
  const appsRef = useRef<string[]>([]);
  const writeChain = useRef(Promise.resolve());

  function enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = writeChain.current.then(fn, fn);
    writeChain.current = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  useEffect(() => {
    invoke<Config>("get_config").then((c) => {
      setHotkey(c.hotkey ?? "");
      hotkeyRef.current = c.hotkey ?? "";
      setApps(c.excluded_apps);
      appsRef.current = c.excluded_apps;
      setMaxItems(c.max_items?.toString() ?? "");
      setRetentionDays(c.retention_days?.toString() ?? "");
      committedLimits.current = {
        max_items: c.max_items,
        retention_days: c.retention_days,
      };
    });
    invoke<string | null>("active_hotkey").then(setActiveHotkey).catch(() => {});
    invoke<boolean>("get_autostart").then(setAutostart).catch(() => {});
    invoke<boolean>("get_paused").then(setPaused).catch(() => {});
    invoke<boolean>("pin_is_set").then(setPinSet).catch(() => {});
    invoke<number>("db_size").then(setDbSize).catch(() => {});
    invoke<string>("platform").then(setOs).catch(() => {});
  }, []);

  async function togglePaused() {
    const next = !paused;
    setPaused(next);
    invoke("set_paused", { paused: next }).catch(() => setPaused(!next));
  }

  async function savePin() {
    const pin = (pinDraft ?? "").trim();
    if (pin && !/^\d{4,}$/.test(pin)) {
      flash(tr("pin_invalid"));
      return;
    }
    try {
      await invoke("set_pin", { pin });
      setPinSet(pin.length > 0);
      setPinDraft(null);
      flash(pin ? tr("pin_saved") : tr("pin_cleared"));
    } catch {
      flash(tr("pin_invalid"));
    }
  }
  async function clearPin() {
    await invoke("set_pin", { pin: "" });
    setPinSet(false);
    setPinDraft(null);
    flash(tr("pin_cleared"));
  }

  async function applyHotkey(accel: string) {
    setRecording(false);
    const previous = hotkeyRef.current;
    setHotkey(accel);
    try {
      // Commit the field only after the shortcut is actually registered.
      // A later set_config reads hotkeyRef and would otherwise store a chord
      // that never took effect.
      const active = await enqueue(async () => {
        const registered = await invoke<string>("set_hotkey", { accel });
        hotkeyRef.current = accel;
        return registered;
      });
      setActiveHotkey(active);
      flash(`${tr("hotkey_label")}: ${prettyAccel(active, os)}`);
    } catch (e) {
      hotkeyRef.current = previous;
      setHotkey(previous);
      flash(`${tr("hotkey_label")}: ${e}`);
    }
  }

  useEffect(() => {
    let alive = true;
    invoke<boolean>("validate_hotkey", { accel: hotkey }).then((ok) => {
      if (alive) setHotkeyOk(ok);
    });
    return () => {
      alive = false;
    };
  }, [hotkey]);

  function toLimit(s: string): number | null {
    const n = parseInt(s, 10);
    return Number.isFinite(n) && n > 0 ? n : null;
  }

  function configWith(patch: Partial<Config>): Config {
    return {
      hotkey: (hotkeyRef.current || "").trim() || null,
      excluded_apps: patch.excluded_apps ?? appsRef.current,
      max_items: patch.max_items !== undefined ? patch.max_items : committedLimits.current.max_items,
      retention_days:
        patch.retention_days !== undefined
          ? patch.retention_days
          : committedLimits.current.retention_days,
    };
  }

  async function persistExclusions(nextApps: string[]) {
    await enqueue(() => invoke("set_config", { config: configWith({ excluded_apps: nextApps }) }));
    appsRef.current = nextApps;
  }

  async function persistLimits() {
    if (!limitsDirty.current) return;
    if (!hotkeyOk) {
      flash(tr("hotkey_invalid"));
      throw new Error("invalid hotkey");
    }
    const max_items = toLimit(maxItems);
    const retention_days = toLimit(retentionDays);
    // Claim the edit before the await. Blur and 完成 can both fire, and the
    // second call must not write the limits again or cancel the close.
    limitsDirty.current = false;
    let removed = 0;
    try {
      removed = await enqueue(() =>
        invoke<number>("set_config", { config: configWith({ max_items, retention_days }) }),
      );
    } catch {
      limitsDirty.current = true;
      flash(tr("save_failed"));
      throw new Error("save failed");
    }
    committedLimits.current = { max_items, retention_days };
    refresh();
    if (removed > 0) flash(tf(lang, "pruned", { n: removed }));
  }

  useEffect(() => {
    onBindFlush(() => persistLimits());
    return () => onBindFlush(null);
  });

  async function toggleAutostart() {
    const next = !autostart;
    try {
      await invoke("set_autostart", { enabled: next });
      setAutostart(next);
    } catch {
      flash(tr("autostart_failed"));
    }
  }

  function armClear(which: "before" | "history" | "all") {
    setConfirmBefore(which === "before");
    setConfirmClear(which === "history");
    setConfirmAll(which === "all");
  }

  async function clearHistory() {
    if (!confirmClear) {
      armClear("history");
      return;
    }
    try {
      const n = await invoke<number>("clear_history", { keepFavorites: true });
      flash(tf(lang, "cleared", { n }));
      refresh();
    } catch {
      flash(tr("clear_failed"));
    }
    setConfirmClear(false);
  }

  async function clearAll() {
    if (!confirmAll) {
      armClear("all");
      return;
    }
    try {
      const n = await invoke<number>("clear_history", { keepFavorites: false });
      flash(tf(lang, "cleared", { n }));
      refresh();
    } catch {
      flash(tr("clear_failed"));
    }
    setConfirmAll(false);
  }

  async function clearBefore() {
    if (!confirmBefore) {
      armClear("before");
      return;
    }
    try {
      const n = await invoke<number>("clear_history_before", { days: Number(clearDays) });
      flash(tf(lang, "cleared", { n }));
      refresh();
    } catch {
      flash(tr("clear_failed"));
    }
    setConfirmBefore(false);
  }

  async function exportHistory() {
    try {
      const path = await invoke<string>("export_history");
      flash(tf(lang, "export_done", { path }));
    } catch {
      flash(tr("export_failed"));
    }
  }

  async function addApp() {
    const a = newApp.trim();
    setNewApp("");
    if (!a || apps.includes(a)) return;
    const next = [...apps, a];
    setApps(next);
    try {
      await persistExclusions(next);
    } catch {
      setApps(apps);
      flash(tr("save_failed"));
    }
  }

  async function removeApp(name: string) {
    const next = apps.filter((x) => x !== name);
    setApps(next);
    try {
      await persistExclusions(next);
    } catch {
      setApps(apps);
      flash(tr("save_failed"));
    }
  }

  return (
    <div
      className="settings"
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        if (confirmBefore || confirmClear || confirmAll) {
          e.preventDefault();
          e.stopPropagation();
          setConfirmBefore(false);
          setConfirmClear(false);
          setConfirmAll(false);
          return;
        }
        if (pinDraft !== null || recording) return;
        e.preventDefault();
        onClose();
      }}
    >
      <div className="set-cols">
        <nav className="set-nav">
          {(["general", "history", "devices"] as const).map((c) => (
            <button type="button"
              key={c}
              className={cat === c ? "nav-item active" : "nav-item"}
              onClick={() => setCat(c)}
            >
              {tr(c === "general" ? "nav_general" : c === "history" ? "nav_history" : "nav_devices")}
            </button>
          ))}
        </nav>

        <div className="set-pane">
          {cat === "general" && (
            <div className="set-group">
              <div className="set-row">
                <div className="set-row-label">
                  <span className="set-row-title">{tr("language")}</span>
                </div>
                <div className="set-row-ctl">
                  <button type="button" className={lang === "en" ? "chip active" : "chip"} onClick={() => onLang("en")}>English</button>
                  <button type="button" className={lang === "zh" ? "chip active" : "chip"} onClick={() => onLang("zh")}>简体中文</button>
                </div>
              </div>
              <div className="set-row stack">
                <div className="set-row-label">
                  <span className="set-row-title">{tr("hotkey_label")}</span>
                </div>
                <div className="set-row-ctl hk-row">
                  {recording ? (
                    <input
                      className="search hk-capture"
                      autoFocus
                      readOnly
                      placeholder={tr("hotkey_press")}
                      onBlur={() => setRecording(false)}
                      onKeyDown={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        if (e.key === "Escape") {
                          setRecording(false);
                          return;
                        }
                        const a = accelFromEvent(e);
                        if (a) void applyHotkey(a);
                      }}
                    />
                  ) : (
                    <span className="hk-display">
                      {hotkey
                        ? prettyAccel(hotkey, os)
                        : activeHotkey
                          ? `${prettyAccel(activeHotkey, os)} · ${tr("hotkey_auto")}`
                          : tr("hotkey_auto")}
                    </span>
                  )}
                  {!hotkeyOk && hotkey && <span className="set-bad">{tr("invalid")}</span>}
                  <button type="button" className="chip" onClick={() => setRecording(true)}>{tr("hotkey_record")}</button>
                  <button type="button" className="chip" onClick={() => void applyHotkey("")}>{tr("hotkey_auto")}</button>
                </div>
              </div>
              <div className="set-row">
                <div className="set-row-label">
                  <span className="set-row-title">{tr("launch_login")}</span>
                </div>
                <div className="set-row-ctl">
                  <label className="switch">
                    <input type="checkbox" role="switch" aria-label={tr("launch_login")} checked={autostart} onChange={toggleAutostart} />
                    <span className="track" />
                  </label>
                </div>
              </div>
              <div className="set-row">
                <div className="set-row-label">
                  <span className="set-row-title">{tr("pause_capture")}</span>
                  <span className="set-row-desc">{tr("pause_capture_desc")}</span>
                </div>
                <div className="set-row-ctl">
                  <label className="switch">
                    <input type="checkbox" role="switch" aria-label={tr("pause_capture")} checked={paused} onChange={togglePaused} />
                    <span className="track" />
                  </label>
                </div>
              </div>
              <div className={pinDraft !== null ? "set-row stack" : "set-row"}>
                <div className="set-row-label">
                  <span className="set-row-title">{tr("app_lock")}</span>
                  <span className="set-row-desc">{tr("app_lock_desc")}</span>
                </div>
                {pinDraft === null ? (
                  <div className="set-row-ctl">
                    <button type="button" className="chip" onClick={() => setPinDraft("")}>
                      {tr(pinSet ? "pin_change" : "pin_set")}
                    </button>
                    {pinSet && (
                      <button type="button" className="chip" onClick={clearPin}>{tr("do_clear")}</button>
                    )}
                  </div>
                ) : (
                  <div className="set-row-ctl pin-edit">
                    <input
                      className="search"
                      type="password"
                      inputMode="numeric"
                      autoFocus
                      placeholder={tr("pin_placeholder")}
                      value={pinDraft}
                      onChange={(e) => setPinDraft(e.target.value)}
                      aria-label={tr("pin_placeholder")}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") void savePin();
                        if (e.key === "Escape") {
                          e.stopPropagation();
                          setPinDraft(null);
                        }
                      }}
                    />
                    <button type="button" className="chip active" onClick={savePin}>{tr("save")}</button>
                    <button type="button" className="chip" onClick={() => setPinDraft(null)}>{tr("cancel")}</button>
                  </div>
                )}
              </div>
              <UpdateRow tr={tr} flash={flash} />
            </div>
          )}

          {cat === "history" && (
            <>
              <div className="set-group">
                <h3 className="set-group-h">{tr("retention_label")}</h3>
                <div className="set-row">
                  <div className="set-row-label">
                    <span className="set-row-title">{tr("max_items")}</span>
                  </div>
                  <div className="set-row-ctl">
                    <input
                      className="search"
                      type="number"
                      min="1"
                      aria-label={tr("max_items")}
                      value={maxItems}
                      onChange={(e) => {
                        limitsDirty.current = true;
                        setMaxItems(e.target.value);
                      }}
                      onBlur={() => void persistLimits().catch(() => {})}
                    />
                  </div>
                </div>
                <div className="set-row">
                  <div className="set-row-label">
                    <span className="set-row-title">{tr("keep_days")}</span>
                  </div>
                  <div className="set-row-ctl">
                    <input
                      className="search"
                      type="number"
                      min="1"
                      aria-label={tr("keep_days")}
                      value={retentionDays}
                      onChange={(e) => {
                        limitsDirty.current = true;
                        setRetentionDays(e.target.value);
                      }}
                      onBlur={() => void persistLimits().catch(() => {})}
                    />
                  </div>
                </div>
                <div className="set-row">
                  <div className="set-row-label">
                    <span className="set-row-title">{tr("disk_usage")}</span>
                  </div>
                  <div className="set-row-ctl">
                    <span className="set-stat">{dbSize == null ? "—" : formatBytes(dbSize)}</span>
                  </div>
                </div>
              </div>

              <div className="set-group">
                <div className="set-row">
                  <div className="set-row-label">
                    <span className="set-row-title">{tr("clear_before")}</span>
                  </div>
                  <div className="set-row-ctl">
                    <select
                      className="search"
                      aria-label={tr("clear_before")}
                      value={clearDays}
                      onChange={(e) => {
                        setClearDays(e.target.value);
                        setConfirmBefore(false);
                      }}
                    >
                      {["1", "7", "30"].map((d) => (
                        <option key={d} value={d}>{d} {tr("days_unit")}</option>
                      ))}
                    </select>
                    <button type="button"
                      className={confirmBefore ? "chip active" : "chip"}
                      onClick={() => void clearBefore()}
                    >
                      {confirmBefore ? tr("clear_confirm") : tr("do_clear")}
                    </button>
                  </div>
                </div>
                <div className="set-row">
                  <div className="set-row-label">
                    <span className="set-row-title">{tr("clear_history")}</span>
                  </div>
                  <div className="set-row-ctl">
                    <button type="button"
                      className={confirmClear ? "chip active" : "chip"}
                      onClick={() => void clearHistory()}
                    >
                      {confirmClear ? tr("clear_confirm") : tr("do_clear")}
                    </button>
                  </div>
                </div>
                <div className="set-row">
                  <div className="set-row-label">
                    <span className="set-row-title">{tr("clear_all")}</span>
                  </div>
                  <div className="set-row-ctl">
                    <button type="button"
                      className={confirmAll ? "chip active" : "chip"}
                      onClick={() => void clearAll()}
                    >
                      {confirmAll ? tr("clear_confirm") : tr("do_clear")}
                    </button>
                  </div>
                </div>
                <div className="set-row">
                  <div className="set-row-label">
                    <span className="set-row-title">{tr("export")}</span>
                  </div>
                  <div className="set-row-ctl">
                    <button type="button" className="chip" onClick={exportHistory}>{tr("do_export")}</button>
                  </div>
                </div>
              </div>

              <div className="set-group">
                <h3 className="set-group-h">{tr("excluded_label")}</h3>
                <ul className="excl">
                  {apps.length === 0 && <li className="empty">{tr("none")}</li>}
                  {apps.map((a) => (
                    <li key={a} className="row">
                      <span className="preview">{a}</span>
                      <button type="button" className="act" aria-label={`${tr("remove")} ${a}`} title={`${tr("remove")} ${a}`} onClick={() => void removeApp(a)}>
                        <X size={14} />
                      </button>
                    </li>
                  ))}
                </ul>
                <div className="excl-add">
                  <input
                    className="search"
                    value={newApp}
                    placeholder={tr("app_placeholder")}
                    onChange={(e) => setNewApp(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") addApp();
                    }}
                  />
                  <button type="button" className="chip" onClick={addApp}>{tr("add")}</button>
                </div>
              </div>
            </>
          )}

          {cat === "devices" && <Devices tr={tr} lang={lang} flash={flash} />}
        </div>
      </div>

      <div className="set-actions">
        <button
          type="button"
          className="chip active"
          // Keep the field focused so its blur-save cannot re-render between
          // mousedown and click and drop this close.
          onMouseDown={(e) => e.preventDefault()}
          onClick={onClose}
        >
          {tr("done")}
        </button>
      </div>
    </div>
  );
}

function Devices({ tr, lang, flash }: { tr: (k: Key) => string; lang: Lang; flash: (m: string) => void }) {
  const [info, setInfo] = useState<SyncInfo | null>(null);
  const [devices, setDevices] = useState<DeviceRow[]>([]);
  const [pairing, setPairing] = useState<PairingInfo | null>(null);
  const [busy, setBusy] = useState(false);
  const [joinToken, setJoinToken] = useState("");
  const [joinCode, setJoinCode] = useState("");
  const [showJoin, setShowJoin] = useState(false);

  function refresh() {
    invoke<SyncInfo>("sync_info").then(setInfo).catch(() => {});
    invoke<DeviceRow[]>("list_devices").then(setDevices).catch(() => {});
  }
  useEffect(() => {
    refresh();
    const uns = [
      listen<string>("device-paired", (e) => {
        flash(tf(lang, "paired", { name: e.payload }));
        setPairing(null);
        refresh();
      }),
      listen<string>("pairing-failed", () => {
        flash(tr("pairing_failed"));
        setPairing(null);
      }),
    ];
    return () => uns.forEach((u) => u.then((f) => f()));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function startPairing() {
    setBusy(true);
    try {
      setPairing(await invoke<PairingInfo>("pairing_start"));
    } catch {
      flash(tr("pairing_start_failed"));
    } finally {
      setBusy(false);
    }
  }
  async function doJoin() {
    if (!joinToken.trim() || !joinCode.trim()) return;
    setBusy(true);
    try {
      await invoke("pairing_join", { token: joinToken.trim(), code: joinCode.trim() });
      flash(tr("joined"));
      setShowJoin(false);
      setJoinToken("");
      setJoinCode("");
      refresh();
    } catch {
      flash(tr("join_failed"));
    } finally {
      setBusy(false);
    }
  }
  async function revoke(recipient: string) {
    try {
      await invoke("remove_device", { recipient });
      refresh();
    } catch {
      flash(tr("revoke_failed"));
    }
  }

  return (
    <div className="set-group devices">
      {info && (
        <h3 className="set-group-h">
          {tr("this_device")} · {info.name}
        </h3>
      )}
      <ul className="excl">
        {devices.length === 0 && <li className="empty">{tr("no_devices")}</li>}
        {devices.map((d) => (
          <li key={d.recipient} className="row">
            <span className="preview" title={d.recipient}>{d.name}</span>
            <button type="button" className="act" aria-label={`${tr("revoke")} ${d.name}`} title={`${tr("revoke")} ${d.name}`} onClick={() => revoke(d.recipient)}><X size={14} /></button>
          </li>
        ))}
      </ul>
      {pairing ? (
        <div className="pair-show">
          <label id="pair-code-label" className="set-label">{tr("code_label")}</label>
          <div className="pair-code" aria-labelledby="pair-code-label">{pairing.code}</div>
          <label className="set-label" htmlFor="pair-share-token">{tr("token_label")}</label>
          <textarea id="pair-share-token" className="search pair-token" readOnly rows={3} value={pairing.token} />
          <span className="set-label">{tr("waiting_join")}</span>
        </div>
      ) : showJoin ? (
        <div className="pair-join">
          <label className="set-label" htmlFor="pair-token">{tr("paste_token")}</label>
          <textarea
            id="pair-token"
            className="search pair-token"
            rows={3}
            value={joinToken}
            placeholder={tr("token_label")}
            onChange={(e) => setJoinToken(e.target.value)}
          />
          <label className="set-label" htmlFor="pair-code">{tr("six_digit")}</label>
          <div className="excl-add">
            <input
              id="pair-code"
              className="search"
              value={joinCode}
              placeholder={tr("six_digit")}
              onChange={(e) => setJoinCode(e.target.value)}
            />
            <button type="button" className="chip active" disabled={busy} onClick={doJoin}>{tr("join")}</button>
            <button type="button" className="chip" onClick={() => setShowJoin(false)}>{tr("cancel")}</button>
          </div>
        </div>
      ) : (
        <div className="excl-add">
          <button type="button" className="chip" disabled={busy} onClick={startPairing}>{tr("add_device")}</button>
          <button type="button" className="chip" disabled={busy} onClick={() => setShowJoin(true)}>{tr("enter_code")}</button>
        </div>
      )}
    </div>
  );
}

function ImagePreview({ id, alt }: { id: string; alt: string }) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    setSrc(null);
    invoke<string | null>("image_data", { id }).then((next) => {
      if (alive) setSrc(next);
    });
    return () => {
      alive = false;
    };
  }, [id]);
  return src ? <img className="thumb" src={src} alt={alt} /> : <span>{alt}</span>;
}

// Small inline thumbnail for image rows in the list (#3). ponytail: loads the
// full PNG data-URL per image row (no separate thumb size) — fine at personal
// scale; add a downscaled thumb column if histories with many images lag.
function RowThumb({ id }: { id: string }) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    setSrc(null);
    invoke<string | null>("image_data", { id }).then((next) => {
      if (alive) setSrc(next);
    });
    return () => {
      alive = false;
    };
  }, [id]);
  if (!src) return null;
  return <img className="row-thumb" src={src} alt="" />;
}
