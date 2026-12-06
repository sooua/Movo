// In-memory stand-in for @tauri-apps/api/core, wired only when Vite runs with
// `--mode e2e`. Production builds do not alias this file. Persistence is
// localStorage so a reload checks that the UI really saved.

import { emit } from "./bus";

export interface Item {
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
  deleted?: boolean;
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

interface DB {
  items: Item[];
  config: Config;
  pin: string;
  paused: boolean;
  autostart: boolean;
  devices: DeviceRow[];
  activeHotkey: string;
}

const KEY = "movo-e2e-db";

function blank(): DB {
  return {
    items: [],
    config: { hotkey: null, excluded_apps: [], max_items: null, retention_days: null },
    pin: "",
    paused: false,
    autostart: false,
    devices: [],
    activeHotkey: "CommandOrControl+Alt+H",
  };
}

function load(): DB {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return blank();
    return { ...blank(), ...JSON.parse(raw) };
  } catch {
    return blank();
  }
}

let db: DB = load();

function save() {
  localStorage.setItem(KEY, JSON.stringify(db));
}

let overlayHidden = false;

const e2e = {
  pastes: [] as string[],
  plainFlags: [] as boolean[],
  copies: [] as string[],
  hides: 0,
  failNextPaste: false,
  failNextRich: false,
  pasteReturnsFalse: false,
  updateMode: "" as "" | "object" | "unsigned",
  failSearch: false,
  pasteDelayMs: 0,
  searchDelayMs: 0,
  failNextHotkey: false,
  capture(partial: Partial<Item> & Pick<Item, "id" | "preview_text">) {
    const now = Date.now();
    db.items.push({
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
    });
    save();
    emit("clip-added");
  },
  hideOverlay() {
    overlayHidden = true;
    e2e.hides += 1;
    emit("overlay-hidden");
  },
  showOverlay() {
    overlayHidden = false;
    emit("overlay-shown");
  },
};

declare global {
  interface Window {
    __movoE2E: typeof e2e;
  }
}

window.__movoE2E = e2e;

function publicItem(it: Item): Item {
  const copy = { ...it };
  delete copy.deleted;
  return copy;
}

function activeItems(): Item[] {
  return db.items.filter((it) => !it.deleted);
}

function byRecency(a: Item, b: Item): number {
  if (a.is_pinned !== b.is_pinned) return a.is_pinned ? -1 : 1;
  if (a.is_favorite !== b.is_favorite) return a.is_favorite ? -1 : 1;
  return b.updated_at - a.updated_at;
}

function matches(it: Item, filter: string): boolean {
  if (filter === "favorite") return it.is_favorite;
  if (filter === "key" || filter === "password") return it.secret_kind === filter;
  if (!filter || filter === "all") return true;
  return it.kind === filter;
}

function search(query: string, limit: number, filter = "all"): { items: Item[]; truncated: boolean } {
  const q = query.trim().toLowerCase();
  let rows = activeItems().filter((it) => matches(it, filter));
  if (q) {
    rows = rows.filter((it) => {
      const hay = `${it.preview_text}\n${it.plain_text ?? ""}`.toLowerCase();
      return hay.includes(q);
    });
  }
  const matched = rows.sort(byRecency);
  return {
    items: matched.slice(0, limit).map(publicItem),
    truncated: matched.length > limit,
  };
}

function toLimit(n: number | null | undefined): number | null {
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : null;
}

/** Mirrors Store::prune: favorites and pins are exempt from both limits. */
function prune(): number {
  const before = db.items.length;
  const days = db.config.retention_days;
  if (days) {
    const cutoff = Date.now() - days * 86_400_000;
    db.items = db.items.filter(
      (it) => it.deleted || it.is_favorite || it.is_pinned || it.created_at >= cutoff,
    );
  }
  const max = db.config.max_items;
  if (max) {
    const ranked = db.items
      .filter((it) => !it.deleted && !it.is_favorite && !it.is_pinned)
      .sort((a, b) => b.updated_at - a.updated_at);
    const drop = new Set(ranked.slice(max).map((it) => it.id));
    db.items = db.items.filter((it) => !drop.has(it.id));
  }
  return before - db.items.length;
}

function pinOk(pin: string): boolean {
  return /^\d{4,64}$/.test(pin);
}

let chain: Promise<unknown> = Promise.resolve();
function enqueue<T>(fn: () => Promise<T> | T): Promise<T> {
  const run = chain.then(fn, fn);
  chain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

export async function invoke<T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
  return enqueue(() => invokeNow(cmd, args)) as Promise<T>;
}

function invokeNow(cmd: string, args: Record<string, unknown>): unknown {
  switch (cmd) {
    case "search_items": {
      const query = String(args.query ?? "");
      const limit = Number(args.limit ?? 200);
      const filter = String(args.filter ?? "all");
      const delay = e2e.searchDelayMs;
      return (async () => {
        if (delay) await new Promise((r) => setTimeout(r, delay));
        if (e2e.failSearch) throw new Error("search unavailable");
        return search(query, limit, filter);
      })();
    }
    case "list_items":
      return search("", Number(args.limit ?? 200), String(args.filter ?? "all")).items;
    case "paste_item": {
      const id = String(args.id);
      const plain = Boolean(args.plain);
      return (async () => {
        if (e2e.pasteDelayMs) await new Promise((r) => setTimeout(r, e2e.pasteDelayMs));
        const it = activeItems().find((row) => row.id === id);
        if (!it) throw new Error("missing item");
        if (e2e.failNextPaste) {
          e2e.failNextPaste = false;
          throw new Error("clipboard busy");
        }
        if (e2e.pasteReturnsFalse) {
          e2e.pasteReturnsFalse = false;
          return { pasted: false, plain, fallback: false };
        }
        const text = (it.plain_text ?? "").trim();
        if (plain && !text) throw new Error("no plain text");
        if (!plain && e2e.failNextRich && it.has_html) {
          e2e.failNextRich = false;
          if (!text) throw new Error("no plain text");
          e2e.pastes.push(id);
          e2e.plainFlags.push(true);
          return { pasted: true, plain: true, fallback: true };
        }
        e2e.pastes.push(id);
        e2e.plainFlags.push(plain);
        return { pasted: true, plain, fallback: false };
      })();
    }
    case "copy_item": {
      const id = String(args.id);
      if (!activeItems().some((it) => it.id === id)) throw new Error("missing item");
      e2e.copies.push(id);
      return null;
    }
    case "delete_item": {
      const id = String(args.id);
      const it = db.items.find((row) => row.id === id && !row.deleted);
      if (!it) throw new Error("missing item");
      it.deleted = true;
      save();
      return null;
    }
    case "restore_item": {
      const id = String(args.id);
      const it = db.items.find((row) => row.id === id && row.deleted);
      if (!it) return false;
      it.deleted = false;
      it.updated_at = Date.now();
      save();
      return true;
    }
    case "toggle_favorite": {
      const it = db.items.find((row) => row.id === args.id && !row.deleted);
      if (!it) throw new Error("missing item");
      it.is_favorite = !it.is_favorite;
      it.updated_at = Date.now();
      save();
      return it.is_favorite;
    }
    case "toggle_pin": {
      const it = db.items.find((row) => row.id === args.id && !row.deleted);
      if (!it) throw new Error("missing item");
      it.is_pinned = !it.is_pinned;
      it.updated_at = Date.now();
      save();
      return it.is_pinned;
    }
    case "add_snippet": {
      const text = String(args.text ?? "").trim();
      if (!text) throw new Error("empty snippet");
      const existing = activeItems().find((it) => (it.plain_text ?? it.preview_text) === text);
      if (existing) {
        existing.is_pinned = true;
        existing.updated_at = Date.now();
      } else {
        const now = Date.now();
        db.items.push({
          id: `snip-${now}`,
          content_hash: `h-${now}`,
          kind: "text",
          preview_text: text,
          plain_text: text,
          has_image: false,
          has_html: false,
          source_app: "snippet",
          is_favorite: false,
          is_pinned: true,
          is_sensitive: false,
          secret_kind: "",
          created_at: now,
          updated_at: now,
        });
      }
      save();
      return null;
    }
    case "pin_is_set":
      return db.pin.length > 0;
    case "set_pin": {
      const pin = String(args.pin ?? "").trim();
      if (pin && !pinOk(pin)) throw new Error("pin must be 4 or more digits");
      db.pin = pin;
      save();
      return null;
    }
    case "verify_pin": {
      if (!db.pin) return true;
      return String(args.pin ?? "").trim() === db.pin;
    }
    case "get_config":
      return db.config;
    case "set_config": {
      const config = args.config as Config;
      db.config = {
        hotkey: config.hotkey ?? null,
        excluded_apps: [...(config.excluded_apps ?? [])],
        max_items: toLimit(config.max_items),
        retention_days: toLimit(config.retention_days),
      };
      const removed = prune();
      save();
      return removed;
    }
    case "set_hotkey": {
      if (e2e.failNextHotkey) {
        e2e.failNextHotkey = false;
        throw new Error("hotkey unavailable");
      }
      const accel = String(args.accel ?? "").trim();
      db.config.hotkey = accel || null;
      db.activeHotkey = accel || "CommandOrControl+Alt+H";
      save();
      return db.activeHotkey;
    }
    case "active_hotkey":
      return db.activeHotkey;
    case "validate_hotkey": {
      const accel = String(args.accel ?? "").trim();
      return accel === "" || accel.includes("+");
    }
    case "get_paused":
      return db.paused;
    case "set_paused": {
      db.paused = Boolean(args.paused);
      save();
      emit("capture-paused", db.paused);
      return null;
    }
    case "get_autostart":
      return db.autostart;
    case "set_autostart":
      db.autostart = Boolean(args.enabled);
      save();
      return null;
    case "platform":
      return "linux";
    case "db_size":
      return 4096;
    case "clear_history": {
      const keep = Boolean(args.keepFavorites);
      const before = db.items.length;
      db.items = db.items.filter((it) => keep && (it.is_favorite || it.is_pinned));
      save();
      return before - db.items.length;
    }
    case "clear_history_before": {
      const days = Number(args.days);
      const cutoff = Date.now() - days * 86_400_000;
      const before = db.items.length;
      db.items = db.items.filter(
        (it) => it.is_favorite || it.is_pinned || it.created_at >= cutoff,
      );
      save();
      return before - db.items.length;
    }
    case "export_history":
      return "/tmp/movo-history-e2e.json";
    case "list_devices":
      return db.devices;
    case "sync_info":
      return { name: "this-pc", recipient: "age1test", epoch: 0 };
    case "pairing_start":
      return { code: "123456", token: "e2e-token" };
    case "pairing_join":
      return null;
    case "remove_device":
      db.devices = db.devices.filter((d) => d.recipient !== args.recipient);
      save();
      return null;
    case "image_data":
      return null;
    case "accessibility_trusted":
      return true;
    case "overlay_visible":
      return !overlayHidden;
    case "hide_overlay":
      e2e.hideOverlay();
      return null;
    case "open_accessibility_settings":
    case "minimize_window":
    case "set_tray_labels":
      return null;
    default:
      throw new Error(`e2e mock has no command: ${cmd}`);
  }
}
