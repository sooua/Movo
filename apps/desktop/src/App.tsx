import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getVersion } from "@tauri-apps/api/app";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import { Lang, loadLang, saveLang, t, Key } from "./i18n";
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

function relTime(ms: number): string {
  const s = Math.max(0, Math.floor((Date.now() - ms) / 1000));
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
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [selected, setSelected] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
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
  // Last item the user explicitly selected, by id — lets selection survive a
  // background re-capture reordering the list (#8) instead of jumping.
  const selectedIdRef = useRef<string | null>(null);
  const tr = (k: Key) => t(lang, k);

  useEffect(() => applyTheme(theme), [theme]);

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
    let alive = true;
    const timer = setTimeout(async () => {
      const rows = await invoke<Item[]>("search_items", { query, limit: 200 });
      if (alive) setItems(rows);
    }, 100);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [query, tick]);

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
        setQuery("");
        setFilter("all");
        setSelected(0);
        selectedIdRef.current = null;
        setTick((n) => n + 1);
        // Re-lock on every summon when a PIN is configured.
        invoke<boolean>("pin_is_set").then(setLocked).catch(() => {});
        searchRef.current?.focus();
      }),
    ];
    return () => uns.forEach((u) => u.then((f) => f()));
  }, []);

  const visible = useMemo(() => {
    return items.filter((it) => {
      if (filter === "favorite") return it.is_favorite;
      if (filter === "key") return it.secret_kind === "key";
      if (filter === "password") return it.secret_kind === "password";
      if (filter !== "all") return it.kind === filter;
      return true;
    });
  }, [items, filter]);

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

  // Move selection and remember which item it is (survives reorders).
  function pick(i: number) {
    setSelected(i);
    selectedIdRef.current = visible[i]?.id ?? null;
  }

  function flash(msg: string) {
    setNotice(msg);
    setTimeout(() => setNotice(null), 2000);
  }

  async function activate(it: Item) {
    try {
      const pasted = await invoke<boolean>("paste_item", { id: it.id });
      if (!pasted) {
        flash("Copied — paste manually");
        // On macOS auto-paste needs Accessibility permission; guide the user.
        // The command returns true off macOS, so this never fires elsewhere.
        const trusted = await invoke<boolean>("accessibility_trusted");
        if (!trusted) setNeedsAx(true);
      }
    } catch (e) {
      flash(`Paste failed: ${e}`);
    }
  }
  async function del(id: string) {
    await invoke("delete_item", { id });
    setTick((n) => n + 1);
  }
  async function star(id: string) {
    await invoke("toggle_favorite", { id });
    setTick((n) => n + 1);
  }
  async function pin(id: string) {
    await invoke("toggle_pin", { id });
    setTick((n) => n + 1);
  }
  async function saveSnippet() {
    const text = (draft ?? "").trim();
    if (!text) return setDraft(null);
    await invoke("add_snippet", { text });
    setDraft(null);
    setTick((n) => n + 1);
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
    if (showSettings) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      pick(Math.min(visible.length - 1, selected + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      pick(Math.max(0, selected - 1));
    } else if (e.key === "Enter") {
      const it = visible[selected];
      if (it) activate(it);
    } else if (e.key === "Escape") {
      e.preventDefault();
      invoke("hide_overlay");
    } else if ((e.metaKey || e.ctrlKey) && e.key >= "1" && e.key <= "9") {
      e.preventDefault();
      const it = visible[Number(e.key) - 1];
      if (it) activate(it);
    } else if ((e.key === "Delete" || e.key === "Backspace") && (e.metaKey || e.ctrlKey)) {
      const it = visible[selected];
      if (it) del(it.id);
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
        <span
          className="home-btn"
          onClick={() => setShowSettings(false)}
          title={tr("tray_show")}
        >
          <MovoMark size={24} />
          <span className="brand">Movo</span>
        </span>
        <span className="count" data-tauri-drag-region>
          {visible.length} {tr("items")}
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
          <button className="tbtn" title={tr("theme")} onClick={toggleTheme}>
            {theme === "dark" ? <Moon size={17} /> : <Sun size={17} />}
          </button>
          {!locked && (
            <button className="tbtn" title={tr("settings")} onClick={() => setShowSettings((s) => !s)}>
              <SettingsIcon size={17} />
            </button>
          )}
          <button className="tbtn" title={tr("minimize")} onClick={() => invoke("minimize_window")}>
            <Minus size={17} />
          </button>
          <button className="tbtn close" title={tr("close")} onClick={() => invoke("hide_overlay")}>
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
          onClose={() => setShowSettings(false)}
          flash={flash}
          refresh={() => setTick((n) => n + 1)}
        />
      ) : (
        <div className="body">
          <div className="left">
            <input
              ref={searchRef}
              className="search"
              autoFocus
              placeholder={tr("search")}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <div className="filters">
              {filters.map((f) => (
                <button
                  key={f}
                  className={filter === f ? "chip active" : "chip"}
                  onClick={() => setFilter(f)}
                >
                  {tr(filterLabel[f])}
                </button>
              ))}
              <button
                className="chip snippet-add"
                title={tr("new_snippet")}
                onClick={() => setDraft(draft === null ? "" : null)}
              >
                <Plus size={14} />
              </button>
            </div>
            {draft !== null && (
              <div className="compose">
                <textarea
                  className="compose-input"
                  autoFocus
                  placeholder={tr("snippet_placeholder")}
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") setDraft(null);
                    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) saveSnippet();
                  }}
                />
                <div className="compose-actions">
                  <button className="chip active" onClick={saveSnippet}>{tr("save")}</button>
                  <button className="chip" onClick={() => setDraft(null)}>{tr("cancel")}</button>
                </div>
              </div>
            )}
            <ul className="list">
              {visible.length === 0 && <li className="empty">{tr("empty")}</li>}
              {visible.map((it, i) => (
                <li
                  key={it.id}
                  className={i === selected ? "row selected" : "row"}
                  onMouseEnter={() => pick(i)}
                  onClick={() => pick(i)}
                  onDoubleClick={() => activate(it)}
                >
                  <span className={i < 9 ? "idx hot" : "idx"}>{i + 1}</span>
                  <span className="kind">
                    {it.is_sensitive ? <Lock size={15} className="kicon" /> : <KindIcon kind={it.kind} />}
                  </span>
                  {it.has_image ? (
                    <RowThumb id={it.id} tr={tr} />
                  ) : (
                    <span className="preview">{it.preview_text}</span>
                  )}
                  {it.is_pinned && <Pin size={12} className="pin-dot" />}
                  <span className="meta">{relTime(it.updated_at)}</span>
                </li>
              ))}
            </ul>
          </div>
          <div className="right">
            <Detail item={visible[selected]} tr={tr} onPaste={activate} onStar={star} onPin={pin} onDelete={del} />
          </div>
        </div>
      )}

      {needsAx && (
        <div className="ax-banner">
          <span>{tr("ax_needed")}</span>
          <button
            className="chip active"
            onClick={() => {
              invoke("open_accessibility_settings");
              setNeedsAx(false);
            }}
          >
            {tr("ax_open")}
          </button>
          <button className="chip" onClick={() => setNeedsAx(false)}>{tr("close")}</button>
        </div>
      )}
      {notice && <div className="notice">{notice}</div>}
      {!showSettings && !locked && (
        <footer className="hints">
          <span><kbd>↑↓</kbd> {tr("hint_move")}</span>
          <span><kbd>↵</kbd> {tr("hint_paste")}</span>
          <span><kbd>{os === "macos" ? "⌘" : "Ctrl"} 1-9</kbd> {tr("hint_quick")}</span>
          <span><kbd>Esc</kbd> {tr("hint_close")}</span>
        </footer>
      )}
    </div>
  );
}

// Detail pane (right column): full content of the selected item + actions.
function Detail({
  item,
  tr,
  onPaste,
  onStar,
  onPin,
  onDelete,
}: {
  item: Item | undefined;
  tr: (k: Key) => string;
  onPaste: (it: Item) => void;
  onStar: (id: string) => void;
  onPin: (id: string) => void;
  onDelete: (id: string) => void;
}) {
  if (!item) return <div className="detail-empty">{tr("empty_detail")}</div>;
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
        <span>· {relTime(item.updated_at)}</span>
        {item.is_sensitive && (
          <span className="meta-sensitive">
            · <Lock size={12} /> {tr("sensitive")}
          </span>
        )}
      </div>
      <div className="detail-body">
        {item.has_image ? (
          <ImagePreview id={item.id} />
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
      <div className="detail-actions">
        <button className="chip active" onClick={() => onPaste(item)}>
          <CornerDownLeft size={15} /> {tr("hint_paste")}
        </button>
        <button className="chip" onClick={() => onStar(item.id)}>
          <Star size={15} fill={item.is_favorite ? "currentColor" : "none"} /> {tr("favorite")}
        </button>
        <button className={item.is_pinned ? "chip active" : "chip"} onClick={() => onPin(item.id)}>
          <Pin size={15} fill={item.is_pinned ? "currentColor" : "none"} /> {tr("pin")}
        </button>
        <button className="chip" onClick={() => onDelete(item.id)}>
          <Trash2 size={15} /> {tr("delete")}
        </button>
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
      {err && <div className="pin-err">{tr("pin_wrong")}</div>}
      <button className="chip active" onClick={submit}>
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
      flash(`${tr("update_error")}: ${e}`);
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
      flash(`${tr("update_error")}: ${e}`);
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
      </div>
      <div className="set-row-ctl">
        {status === "available" ? (
          <button className="chip active" onClick={doInstall}>{tr("update_install")}</button>
        ) : (
          <button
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
  flash,
  refresh,
}: {
  tr: (k: Key) => string;
  lang: Lang;
  onLang: (l: Lang) => void;
  onClose: () => void;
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

  useEffect(() => {
    invoke<Config>("get_config").then((c) => {
      setHotkey(c.hotkey ?? "");
      setApps(c.excluded_apps);
      setMaxItems(c.max_items?.toString() ?? "");
      setRetentionDays(c.retention_days?.toString() ?? "");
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
    await invoke("set_pin", { pin });
    setPinSet(pin.length > 0);
    setPinDraft(null);
    flash(pin ? tr("pin_saved") : tr("pin_cleared"));
  }
  async function clearPin() {
    await invoke("set_pin", { pin: "" });
    setPinSet(false);
    setPinDraft(null);
    flash(tr("pin_cleared"));
  }

  async function applyHotkey(accel: string) {
    try {
      const active = await invoke<string>("set_hotkey", { accel });
      setHotkey(accel);
      setActiveHotkey(active);
      flash(`${tr("hotkey_label")}: ${prettyAccel(active, os)}`);
    } catch (e) {
      flash(`${tr("hotkey_label")}: ${e}`);
    }
    setRecording(false);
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

  async function toggleAutostart() {
    const next = !autostart;
    try {
      await invoke("set_autostart", { enabled: next });
      setAutostart(next);
    } catch {
      flash("Could not change launch-at-login");
    }
  }

  async function save() {
    if (!hotkeyOk) {
      flash("Invalid hotkey — fix or clear it");
      return;
    }
    const config: Config = {
      hotkey: hotkey.trim() || null,
      excluded_apps: apps,
      max_items: toLimit(maxItems),
      retention_days: toLimit(retentionDays),
    };
    try {
      await invoke("set_config", { config });
      flash("Saved");
      refresh();
      onClose();
    } catch {
      flash("Could not save settings");
    }
  }

  async function clearHistory() {
    if (!confirmClear) {
      setConfirmClear(true);
      return;
    }
    try {
      const n = await invoke<number>("clear_history", { keepFavorites: true });
      flash(`Cleared ${n}`);
      refresh();
    } catch {
      flash("Could not clear history");
    }
    setConfirmClear(false);
  }

  async function clearAll() {
    if (!confirmAll) {
      setConfirmAll(true);
      return;
    }
    try {
      const n = await invoke<number>("clear_history", { keepFavorites: false });
      flash(`Cleared ${n}`);
      refresh();
    } catch {
      flash("Could not clear history");
    }
    setConfirmAll(false);
  }

  async function clearBefore() {
    if (!confirmBefore) {
      setConfirmBefore(true);
      return;
    }
    try {
      const n = await invoke<number>("clear_history_before", { days: Number(clearDays) });
      flash(`Cleared ${n}`);
      refresh();
    } catch {
      flash("Could not clear history");
    }
    setConfirmBefore(false);
  }

  async function exportHistory() {
    try {
      const path = await invoke<string>("export_history");
      flash(`${tr("export")} → ${path}`);
    } catch (e) {
      flash(`Export failed: ${e}`);
    }
  }

  function addApp() {
    const a = newApp.trim();
    if (a && !apps.includes(a)) setApps([...apps, a]);
    setNewApp("");
  }

  return (
    <div className="settings">
      <div className="set-cols">
        <nav className="set-nav">
          {(["general", "history", "devices"] as const).map((c) => (
            <button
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
              <h3 className="set-group-h">{tr("nav_general")}</h3>
              <div className="set-row">
                <div className="set-row-label">
                  <span className="set-row-title">{tr("language")}</span>
                </div>
                <div className="set-row-ctl">
                  <button className={lang === "en" ? "chip active" : "chip"} onClick={() => onLang("en")}>English</button>
                  <button className={lang === "zh" ? "chip active" : "chip"} onClick={() => onLang("zh")}>简体中文</button>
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
                        const a = accelFromEvent(e);
                        if (a) applyHotkey(a);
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
                  <button className="chip" onClick={() => setRecording(true)}>{tr("hotkey_record")}</button>
                  <button className="chip" onClick={() => applyHotkey("")}>{tr("hotkey_auto")}</button>
                </div>
              </div>
              <div className="set-row">
                <div className="set-row-label">
                  <span className="set-row-title">{tr("launch_login")}</span>
                </div>
                <div className="set-row-ctl">
                  <label className="switch">
                    <input type="checkbox" role="switch" checked={autostart} onChange={toggleAutostart} />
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
                    <input type="checkbox" role="switch" checked={paused} onChange={togglePaused} />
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
                    <button className="chip" onClick={() => setPinDraft("")}>
                      {tr(pinSet ? "pin_change" : "pin_set")}
                    </button>
                    {pinSet && (
                      <button className="chip" onClick={clearPin}>{tr("do_clear")}</button>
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
                      onKeyDown={(e) => {
                        if (e.key === "Enter") savePin();
                        if (e.key === "Escape") setPinDraft(null);
                      }}
                    />
                    <button className="chip active" onClick={savePin}>{tr("save")}</button>
                    <button className="chip" onClick={() => setPinDraft(null)}>{tr("cancel")}</button>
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
                      value={maxItems}
                      placeholder={tr("max_items")}
                      onChange={(e) => setMaxItems(e.target.value)}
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
                      value={retentionDays}
                      placeholder={tr("keep_days")}
                      onChange={(e) => setRetentionDays(e.target.value)}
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
                    <button
                      className={confirmBefore ? "chip active" : "chip"}
                      onClick={clearBefore}
                      onMouseLeave={() => setConfirmBefore(false)}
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
                    <button
                      className={confirmClear ? "chip active" : "chip"}
                      onClick={clearHistory}
                      onMouseLeave={() => setConfirmClear(false)}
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
                    <button
                      className={confirmAll ? "chip active" : "chip"}
                      onClick={clearAll}
                      onMouseLeave={() => setConfirmAll(false)}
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
                    <button className="chip" onClick={exportHistory}>{tr("do_export")}</button>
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
                      <button className="act" title={tr("remove")} onClick={() => setApps(apps.filter((x) => x !== a))}>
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
                  <button className="chip" onClick={addApp}>{tr("add")}</button>
                </div>
              </div>
            </>
          )}

          {cat === "devices" && <Devices tr={tr} flash={flash} />}
        </div>
      </div>

      <div className="set-actions">
        <button className="chip" onClick={onClose}>{tr("cancel")}</button>
        <button className="chip active" onClick={save}>{tr("save")}</button>
      </div>
    </div>
  );
}

function Devices({ tr, flash }: { tr: (k: Key) => string; flash: (m: string) => void }) {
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
        flash(`Paired ${e.payload}`);
        setPairing(null);
        refresh();
      }),
      listen<string>("pairing-failed", (e) => {
        flash(`Pairing failed: ${e.payload}`);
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
    } catch (err) {
      flash(`Could not start pairing: ${err}`);
    } finally {
      setBusy(false);
    }
  }
  async function doJoin() {
    if (!joinToken.trim() || !joinCode.trim()) return;
    setBusy(true);
    try {
      await invoke("pairing_join", { token: joinToken.trim(), code: joinCode.trim() });
      flash("Joined");
      setShowJoin(false);
      setJoinToken("");
      setJoinCode("");
      refresh();
    } catch (err) {
      flash(`Join failed: ${err}`);
    } finally {
      setBusy(false);
    }
  }
  async function revoke(recipient: string) {
    try {
      await invoke("remove_device", { recipient });
      refresh();
    } catch (err) {
      flash(`Could not revoke: ${err}`);
    }
  }

  return (
    <div className="set-group devices">
      <h3 className="set-group-h">
        {tr("devices")}{info ? ` — ${tr("this_device")}: ${info.name}` : ""}
      </h3>
      <ul className="excl">
        {devices.length === 0 && <li className="empty">{tr("no_devices")}</li>}
        {devices.map((d) => (
          <li key={d.recipient} className="row">
            <span className="preview" title={d.recipient}>{d.name}</span>
            <button className="act" title={tr("revoke")} onClick={() => revoke(d.recipient)}><X size={14} /></button>
          </li>
        ))}
      </ul>
      {pairing ? (
        <div className="pair-show">
          <label className="set-label">{tr("code_label")}</label>
          <div className="pair-code">{pairing.code}</div>
          <label className="set-label">{tr("token_label")}</label>
          <textarea className="search pair-token" readOnly rows={3} value={pairing.token} />
          <span className="set-label">{tr("waiting_join")}</span>
        </div>
      ) : showJoin ? (
        <div className="pair-join">
          <label className="set-label">{tr("paste_token")}</label>
          <textarea
            className="search pair-token"
            rows={3}
            value={joinToken}
            placeholder={tr("token_label")}
            onChange={(e) => setJoinToken(e.target.value)}
          />
          <div className="excl-add">
            <input
              className="search"
              value={joinCode}
              placeholder={tr("six_digit")}
              onChange={(e) => setJoinCode(e.target.value)}
            />
            <button className="chip active" disabled={busy} onClick={doJoin}>{tr("join")}</button>
            <button className="chip" onClick={() => setShowJoin(false)}>{tr("cancel")}</button>
          </div>
        </div>
      ) : (
        <div className="excl-add">
          <button className="chip" disabled={busy} onClick={startPairing}>{tr("add_device")}</button>
          <button className="chip" disabled={busy} onClick={() => setShowJoin(true)}>{tr("enter_code")}</button>
        </div>
      )}
    </div>
  );
}

function ImagePreview({ id }: { id: string }) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    invoke<string | null>("image_data", { id }).then(setSrc);
  }, [id]);
  return src ? <img className="thumb" src={src} alt="" /> : <span>image…</span>;
}

// Small inline thumbnail for image rows in the list (#3). ponytail: loads the
// full PNG data-URL per image row (no separate thumb size) — fine at personal
// scale; add a downscaled thumb column if histories with many images lag.
function RowThumb({ id, tr }: { id: string; tr: (k: Key) => string }) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    invoke<string | null>("image_data", { id }).then(setSrc);
  }, [id]);
  return (
    <span className="preview preview-img">
      {src ? <img className="row-thumb" src={src} alt="" /> : tr("kind_image")}
    </span>
  );
}
