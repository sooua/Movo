import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

interface Item {
  id: string;
  content_hash: string;
  kind: "text" | "url" | "image";
  preview_text: string;
  plain_text: string | null;
  has_image: boolean;
  source_app: string | null;
  is_favorite: boolean;
  is_sensitive: boolean;
  created_at: number;
  updated_at: number;
}

type Filter = "all" | "text" | "url" | "image" | "favorite";

interface Config {
  hotkey: string | null;
  excluded_apps: string[];
  max_items: number | null;
  retention_days: number | null;
}

interface DeviceRow {
  recipient: string;
  name: string;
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

const KIND_ICON: Record<Item["kind"], string> = {
  text: "¶",
  url: "↗",
  image: "▦",
};

function relTime(ms: number): string {
  const s = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

export function App() {
  const [items, setItems] = useState<Item[]>([]);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [selected, setSelected] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [showSettings, setShowSettings] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);

  // Backend FTS5 search. Debounced; also re-runs when `tick` bumps (new clip
  // captured, or overlay re-summoned). Blank query returns the full list.
  useEffect(() => {
    let alive = true;
    const t = setTimeout(async () => {
      const rows = await invoke<Item[]>("search_items", { query, limit: 200 });
      if (alive) setItems(rows);
    }, 100);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [query, tick]);

  useEffect(() => {
    const uns = [
      listen("clip-added", () => setTick((n) => n + 1)),
      listen("overlay-shown", () => {
        setQuery("");
        setFilter("all");
        setSelected(0);
        setTick((n) => n + 1);
        searchRef.current?.focus();
      }),
    ];
    return () => uns.forEach((u) => u.then((f) => f()));
  }, []);

  // Kind / favorite chips filter the FTS results client-side.
  const visible = useMemo(() => {
    return items.filter((it) => {
      if (filter === "favorite") return it.is_favorite;
      if (filter !== "all") return it.kind === filter;
      return true;
    });
  }, [items, filter]);

  useEffect(() => {
    if (selected >= visible.length) setSelected(Math.max(0, visible.length - 1));
  }, [visible.length, selected]);

  function flash(msg: string) {
    setNotice(msg);
    setTimeout(() => setNotice(null), 2000);
  }

  // Selecting an item pastes it into the previously-focused app (text or image):
  // copy → hide overlay → simulate paste. If the OS blocks input simulation it
  // degrades to copy-only.
  async function activate(it: Item) {
    try {
      const pasted = await invoke<boolean>("paste_item", { id: it.id });
      if (!pasted) flash("Copied — auto-paste unavailable, paste manually");
    } catch {
      flash("Could not paste item");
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

  function onKeyDown(e: React.KeyboardEvent) {
    if (showSettings) return; // settings panel handles its own keys
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setSelected((s) => Math.min(visible.length - 1, s + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setSelected((s) => Math.max(0, s - 1));
    } else if (e.key === "Enter") {
      const it = visible[selected];
      if (it) activate(it);
    } else if (e.key === "Escape") {
      e.preventDefault();
      invoke("hide_overlay");
    } else if ((e.metaKey || e.ctrlKey) && e.key >= "1" && e.key <= "9") {
      // Quick-select: ⌘/Ctrl + 1..9 pastes the Nth visible item.
      e.preventDefault();
      const it = visible[Number(e.key) - 1];
      if (it) activate(it);
    } else if ((e.key === "Delete" || e.key === "Backspace") && (e.metaKey || e.ctrlKey)) {
      const it = visible[selected];
      if (it) del(it.id);
    }
  }

  const filters: Filter[] = ["all", "text", "url", "image", "favorite"];

  return (
    <div className="app" onKeyDown={onKeyDown}>
      <header className="header">
        <span className="brand">Movo</span>
        <span className="count">{visible.length} items</span>
        <button
          className="act gear"
          title="settings"
          onClick={() => setShowSettings((s) => !s)}
        >
          ⚙
        </button>
      </header>
      {showSettings && (
        <Settings
          onClose={() => setShowSettings(false)}
          flash={flash}
          refresh={() => setTick((n) => n + 1)}
        />
      )}
      <input
        ref={searchRef}
        className="search"
        autoFocus
        placeholder="Search clipboard history…"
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
            {f}
          </button>
        ))}
      </div>
      <ul className="list">
        {visible.length === 0 && <li className="empty">No items</li>}
        {visible.map((it, i) => (
          <li
            key={it.id}
            className={i === selected ? "row selected" : "row"}
            onMouseEnter={() => setSelected(i)}
            onClick={() => activate(it)}
          >
            <span className="idx">{i < 9 ? i + 1 : ""}</span>
            <span className="kind">{it.is_sensitive ? "🔒" : KIND_ICON[it.kind]}</span>
            <span className="preview">
              {it.has_image ? <ImagePreview id={it.id} /> : it.preview_text}
            </span>
            <span className="meta">{relTime(it.updated_at)}</span>
            <button
              className={it.is_favorite ? "act fav" : "act"}
              title="favorite"
              onClick={(e) => {
                e.stopPropagation();
                star(it.id);
              }}
            >
              {it.is_favorite ? "★" : "☆"}
            </button>
            <button
              className="act"
              title="delete"
              onClick={(e) => {
                e.stopPropagation();
                del(it.id);
              }}
            >
              ✕
            </button>
          </li>
        ))}
      </ul>
      <Detail item={visible[selected]} />
      {notice && <div className="notice">{notice}</div>}
      <footer className="hints">
        <span><kbd>↑↓</kbd> move</span>
        <span><kbd>Enter</kbd> paste</span>
        <span><kbd>⌘1-9</kbd> quick</span>
        <span><kbd>Esc</kbd> close</span>
        <span><kbd>⌘⌫</kbd> delete</span>
      </footer>
    </div>
  );
}

function Settings({
  onClose,
  flash,
  refresh,
}: {
  onClose: () => void;
  flash: (m: string) => void;
  refresh: () => void;
}) {
  const [hotkey, setHotkey] = useState("");
  const [hotkeyOk, setHotkeyOk] = useState(true);
  const [apps, setApps] = useState<string[]>([]);
  const [newApp, setNewApp] = useState("");
  const [maxItems, setMaxItems] = useState("");
  const [retentionDays, setRetentionDays] = useState("");
  const [confirmClear, setConfirmClear] = useState(false);
  const [autostart, setAutostart] = useState(false);

  useEffect(() => {
    invoke<Config>("get_config").then((c) => {
      setHotkey(c.hotkey ?? "");
      setApps(c.excluded_apps);
      setMaxItems(c.max_items?.toString() ?? "");
      setRetentionDays(c.retention_days?.toString() ?? "");
    });
    invoke<boolean>("get_autostart").then(setAutostart).catch(() => {});
  }, []);

  async function toggleAutostart() {
    const next = !autostart;
    try {
      await invoke("set_autostart", { enabled: next });
      setAutostart(next);
    } catch {
      flash("Could not change launch-at-login");
    }
  }

  // Validate the accelerator on the Rust side so a typo is flagged before it
  // silently falls back to auto-probe on restart. Blank = auto (valid).
  useEffect(() => {
    let alive = true;
    invoke<boolean>("validate_hotkey", { accel: hotkey }).then((ok) => {
      if (alive) setHotkeyOk(ok);
    });
    return () => {
      alive = false;
    };
  }, [hotkey]);

  // Blank / non-positive number field → null (unlimited).
  function toLimit(s: string): number | null {
    const n = parseInt(s, 10);
    return Number.isFinite(n) && n > 0 ? n : null;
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
      flash("Saved — hotkey changes apply on restart");
      refresh();
      onClose();
    } catch {
      flash("Could not save settings");
    }
  }

  // Two-click confirm (no blocking browser dialog): first click arms, second
  // wipes. Keeps favorites.
  async function clearHistory() {
    if (!confirmClear) {
      setConfirmClear(true);
      return;
    }
    try {
      const n = await invoke<number>("clear_history", { keepFavorites: true });
      flash(`Cleared ${n} items (favorites kept)`);
      refresh();
    } catch {
      flash("Could not clear history");
    }
    setConfirmClear(false);
  }

  function addApp() {
    const a = newApp.trim();
    if (a && !apps.includes(a)) setApps([...apps, a]);
    setNewApp("");
  }

  return (
    <div className="settings">
      <label className="set-label">
        Global hotkey (restart to apply)
        {hotkey.trim() !== "" && (
          <span className={hotkeyOk ? "set-ok" : "set-bad"}>
            {hotkeyOk ? " ✓" : " ✗ invalid"}
          </span>
        )}
      </label>
      <input
        className="search"
        value={hotkey}
        placeholder="CommandOrControl+Alt+H"
        onChange={(e) => setHotkey(e.target.value)}
      />
      <button
        className={autostart ? "chip active" : "chip"}
        onClick={toggleAutostart}
      >
        {autostart ? "✓ Launch at login" : "Launch at login"}
      </button>
      <label className="set-label">Retention (blank = unlimited)</label>
      <div className="excl-add">
        <input
          className="search"
          type="number"
          min="1"
          value={maxItems}
          placeholder="max items"
          onChange={(e) => setMaxItems(e.target.value)}
        />
        <input
          className="search"
          type="number"
          min="1"
          value={retentionDays}
          placeholder="keep days"
          onChange={(e) => setRetentionDays(e.target.value)}
        />
      </div>
      <button
        className={confirmClear ? "chip active" : "chip"}
        onClick={clearHistory}
        onMouseLeave={() => setConfirmClear(false)}
      >
        {confirmClear ? "click again to confirm" : "Clear history (keep favorites)"}
      </button>
      <label className="set-label">Excluded apps — extra (built-in password managers always excluded)</label>
      <ul className="excl">
        {apps.length === 0 && <li className="empty">none</li>}
        {apps.map((a) => (
          <li key={a} className="row">
            <span className="preview">{a}</span>
            <button className="act" title="remove" onClick={() => setApps(apps.filter((x) => x !== a))}>
              ✕
            </button>
          </li>
        ))}
      </ul>
      <div className="excl-add">
        <input
          className="search"
          value={newApp}
          placeholder="app name substring, e.g. keychain"
          onChange={(e) => setNewApp(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") addApp();
          }}
        />
        <button className="chip" onClick={addApp}>add</button>
      </div>
      <Devices flash={flash} />
      <div className="set-actions">
        <button className="chip" onClick={onClose}>cancel</button>
        <button className="chip active" onClick={save}>save</button>
      </div>
    </div>
  );
}

// Device pairing + allowlist (phase 5). Host shows a code + token; guest pastes
// them. Listed devices can be revoked (which rotates the group key on the Rust
// side). Pairing itself needs both devices reachable on the LAN.
function Devices({ flash }: { flash: (m: string) => void }) {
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
    if (!joinToken.trim() || !joinCode.trim()) {
      flash("Enter both the token and the code");
      return;
    }
    setBusy(true);
    try {
      await invoke("pairing_join", { token: joinToken.trim(), code: joinCode.trim() });
      flash("Joined — group key received");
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
      flash("Device revoked — group key rotated");
      refresh();
    } catch (err) {
      flash(`Could not revoke: ${err}`);
    }
  }

  return (
    <div className="devices">
      <label className="set-label">
        Devices{info ? ` — this: ${info.name} (epoch ${info.epoch})` : ""}
      </label>
      <ul className="excl">
        {devices.length === 0 && <li className="empty">no paired devices</li>}
        {devices.map((d) => (
          <li key={d.recipient} className="row">
            <span className="preview" title={d.recipient}>{d.name}</span>
            <button className="act" title="revoke" onClick={() => revoke(d.recipient)}>✕</button>
          </li>
        ))}
      </ul>

      {pairing ? (
        <div className="pair-show">
          <label className="set-label">Code (read to the other device)</label>
          <div className="pair-code">{pairing.code}</div>
          <label className="set-label">Token (paste on the other device)</label>
          <textarea className="search pair-token" readOnly rows={3} value={pairing.token} />
          <span className="set-label">Waiting for the other device to join…</span>
        </div>
      ) : showJoin ? (
        <div className="pair-join">
          <label className="set-label">Paste the token from the other device</label>
          <textarea
            className="search pair-token"
            rows={3}
            value={joinToken}
            placeholder="pairing token"
            onChange={(e) => setJoinToken(e.target.value)}
          />
          <div className="excl-add">
            <input
              className="search"
              value={joinCode}
              placeholder="6-digit code"
              onChange={(e) => setJoinCode(e.target.value)}
            />
            <button className="chip active" disabled={busy} onClick={doJoin}>join</button>
            <button className="chip" onClick={() => setShowJoin(false)}>cancel</button>
          </div>
        </div>
      ) : (
        <div className="excl-add">
          <button className="chip" disabled={busy} onClick={startPairing}>
            Add device (show code)
          </button>
          <button className="chip" disabled={busy} onClick={() => setShowJoin(true)}>
            Enter code
          </button>
        </div>
      )}
    </div>
  );
}

// Detail pane for the selected item: full text (or full image) plus metadata.
function Detail({ item }: { item: Item | undefined }) {
  if (!item) return null;
  return (
    <div className="detail">
      <div className="detail-meta">
        <span>{item.kind}</span>
        {item.source_app && <span>· {item.source_app}</span>}
        <span>· {relTime(item.updated_at)}</span>
        {item.is_sensitive && <span>· 🔒 sensitive</span>}
      </div>
      <div className="detail-body">
        {item.has_image ? (
          <ImagePreview id={item.id} />
        ) : (
          item.plain_text || item.preview_text
        )}
      </div>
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
