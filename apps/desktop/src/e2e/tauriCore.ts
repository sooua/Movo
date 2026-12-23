// In-memory stand-in for @tauri-apps/api/core, wired only when Vite runs with
// `--mode e2e`. Production builds do not alias this file. Persistence is
// localStorage so a reload checks that the UI really saved.

import { appName } from "../lib/smart";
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
  ocr_text?: string | null;
  label?: string;
  abbrev?: string;
  deleted?: boolean;
  /** Formatted version of a rich-text item. */
  html?: string;
}

interface Config {
  hotkey: string | null;
  excluded_apps: string[];
  max_items: number | null;
  retention_days: number | null;
  sensitive_ttl_minutes?: number | null;
  ocr_enabled?: boolean;
  expander_enabled?: boolean;
  ai_base_url?: string;
  ai_model?: string;
  backup_dir?: string | null;
  backup_interval_hours?: number | null;
}

/** A backup "file": what was saved and the password it was sealed with. */
interface BackupFile {
  path: string;
  password: string;
  items: Item[];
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
  /** API keys by the origin they were saved for. */
  aiKeys: Record<string, string>;
  backupPassword: string;
  backups: BackupFile[];
  backupLast: number | null;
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
    aiKeys: {},
    backupPassword: "",
    backups: [],
    backupLast: null,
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

export const e2e = {
  pastes: [] as string[],
  copies: [] as string[],
  /** Text pasted or copied directly (edited text, merges, snippet variables). */
  texts: [] as string[],
  queued: [] as string[],
  hides: 0,
  failNextPaste: false,
  pasteReturnsFalse: false,
  failSearch: false,
  pasteDelayMs: 0,
  searchDelayMs: 0,
  /** Milliseconds a PIN check, and the question whether one is set, take. */
  pinDelayMs: 0,
  failNextHotkey: false,
  /** Files opened or revealed: "open:<path>" or "reveal:<path>". */
  openedPaths: [] as string[],
  /** Source-app icons the backend can find (data URLs by app id). */
  appIcons: {
    "Code.exe": "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  } as Record<string, string>,
  /** Model lists by API address; any other address fails like an unreachable server. */
  aiModels: {} as Record<string, string[]>,
  /** Milliseconds a model list takes, by API address. */
  aiModelDelays: {} as Record<string, number>,
  /** Model list requests made, with the key each one carried. */
  aiModelCalls: [] as { url: string; key: string | null }[],
  failNextConfig: false,
  /** Every search the UI made. */
  searches: [] as { query: string; limit: number }[],
  /** AI requests made, and the reply (or error code) the next one gets. */
  aiCalls: [] as { id: string; action: string; prompt: string | null }[],
  aiReply: null as string | null,
  failNextAi: null as string | null,
  /** What the next native open-file/folder dialog returns (null = cancelled). */
  dialogResult: null as string | null,
  hideOverlay() {
    overlayHidden = true;
    e2e.hides += 1;
    emit("overlay-hidden");
  },
  showOverlay() {
    overlayHidden = false;
    emit("overlay-shown");
  },
  /** The backend found an app's icon after the list was loaded. */
  iconFound(app: string, url: string) {
    e2e.appIcons[app] = url;
    emit("app-icon");
  },
};

declare global {
  interface Window {
    __movoE2E: typeof e2e;
  }
}

window.__movoE2E = e2e;

function publicItem(it: Item): Item {
  const copy = { ocr_text: null, label: "", abbrev: "", ...it };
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

interface ItemFilter {
  kind: string | null;
  sensitive: boolean;
  favorite: boolean;
  source_app: string | null;
  label: string | null;
  since: number | null;
}

/** Mirrors Store::search_filtered: every word matches somewhere, app-only matches go last. */
function search(query: string, limit: number, f?: ItemFilter): Item[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  let rows = activeItems().filter(
    (it) =>
      !f ||
      ((f.kind === null || it.kind === f.kind) &&
        (!f.sensitive || it.is_sensitive) &&
        (!f.favorite || it.is_favorite) &&
        (f.source_app === null || it.source_app === f.source_app) &&
        (f.label === null || it.label === f.label) &&
        (f.since === null || it.updated_at >= f.since)),
  );
  const own = (it: Item, w: string) =>
    [it.preview_text, it.plain_text, it.ocr_text, it.label, it.abbrev].some((s) => s?.toLowerCase().includes(w));
  const fromApp = (it: Item, w: string) => w.length >= 3 && !!appName(it.source_app)?.toLowerCase().includes(w);
  rows = rows.filter((it) => words.every((w) => own(it, w) || fromApp(it, w)));
  const appOnly = (it: Item) => Number(!words.every((w) => own(it, w)));
  return rows.sort((a, b) => appOnly(a) - appOnly(b) || byRecency(a, b)).slice(0, limit).map(publicItem);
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

/** Mirrors Store::set_abbrev: one word, at most 32 characters, unique among live items. */
function checkAbbrev(raw: string, id: string | null): string {
  const abbrev = raw.trim();
  if (/\s/.test(abbrev) || [...abbrev].length > 32) throw "abbrev_invalid";
  if (abbrev && activeItems().some((it) => it.abbrev === abbrev && it.id !== id)) throw "abbrev_taken";
  return abbrev;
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
  // Model lists come from the network: they overlap and can finish out of order.
  if (cmd === "ai_models") return (await invokeNow(cmd, args)) as T;
  return enqueue(() => invokeNow(cmd, args)) as Promise<T>;
}

function invokeNow(cmd: string, args: Record<string, unknown>): unknown {
  switch (cmd) {
    case "search_items": {
      const query = String(args.query ?? "");
      const limit = Number(args.limit ?? 200);
      const delay = e2e.searchDelayMs;
      return (async () => {
        if (delay) await new Promise((r) => setTimeout(r, delay));
        if (e2e.failSearch) throw new Error("search unavailable");
        e2e.searches.push({ query, limit });
        return search(query, limit, args.filter as ItemFilter | undefined);
      })();
    }
    case "list_items":
      return search("", Number(args.limit ?? 200));
    case "paste_item": {
      const id = String(args.id);
      return (async () => {
        if (e2e.pasteDelayMs) await new Promise((r) => setTimeout(r, e2e.pasteDelayMs));
        if (!activeItems().some((it) => it.id === id)) throw new Error("missing item");
        if (e2e.failNextPaste) {
          e2e.failNextPaste = false;
          throw new Error("clipboard busy");
        }
        if (e2e.pasteReturnsFalse) {
          e2e.pasteReturnsFalse = false;
          return false;
        }
        e2e.pastes.push(id);
        return true;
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
    case "delete_items": {
      for (const id of (args.ids as string[]) ?? []) {
        const it = db.items.find((row) => row.id === id && !row.deleted);
        if (it) it.deleted = true;
      }
      save();
      return null;
    }
    case "set_label": {
      const it = db.items.find((row) => row.id === args.id && !row.deleted);
      if (!it) throw new Error("missing item");
      it.label = String(args.label ?? "").trim();
      save();
      return null;
    }
    case "paste_text":
      e2e.texts.push(String(args.text ?? ""));
      return true;
    case "copy_text":
      e2e.texts.push(String(args.text ?? ""));
      return null;
    case "item_html":
      return db.items.find((it) => it.id === args.id)?.html ?? null;
    case "clipboard_text":
      return "";
    case "start_paste_queue":
      e2e.queued = [...((args.ids as string[]) ?? [])];
      e2e.hideOverlay();
      return null;
    case "cancel_paste_queue":
      e2e.queued = [];
      return null;
    case "open_url":
      return null;
    case "app_icons":
      return Object.fromEntries(
        (args.apps as string[]).filter((a) => e2e.appIcons[a]).map((a) => [a, e2e.appIcons[a]]),
      );
    case "item_sources": {
      const distinct = (values: (string | null | undefined)[]) => [...new Set(values.filter((v): v is string => !!v))].sort();
      return {
        apps: distinct(activeItems().map((it) => it.source_app)).filter((a) => a !== "snippet"),
        labels: distinct(activeItems().map((it) => it.label)),
      };
    }
    case "ai_models": {
      const url = String(args.baseUrl);
      e2e.aiModelCalls.push({ url, key: db.aiKeys[new URL(url).origin] ?? null });
      return (async () => {
        await new Promise((r) => setTimeout(r, e2e.aiModelDelays[url] ?? 0));
        const list = e2e.aiModels[url];
        if (!list) throw "HTTP 404: not found";
        return list;
      })();
    }
    case "open_path": {
      const path = String(args.path);
      // Paths with "missing" in them stand for files that are gone.
      if (path.includes("missing")) return Promise.reject("file_missing");
      e2e.openedPaths.push(`${args.reveal ? "reveal" : "open"}:${path}`);
      return null;
    }
    case "drag_payload":
      throw new Error("drag is native only");
    case "set_abbrev": {
      const it = activeItems().find((row) => row.id === args.id);
      if (!it) throw new Error("missing item");
      it.abbrev = checkAbbrev(String(args.abbrev ?? ""), it.id);
      save();
      return null;
    }
    case "ai_key_set":
      return !!db.aiKeys[new URL(String(args.baseUrl)).origin];
    case "set_ai_key":
      db.aiKeys[new URL(String(args.baseUrl)).origin] = String(args.key ?? "").trim();
      save();
      return null;
    case "ai_run": {
      const it = activeItems().find((row) => row.id === args.id);
      if (!it) throw new Error("item not found");
      e2e.aiCalls.push({ id: it.id, action: String(args.action), prompt: (args.prompt as string | null) ?? null });
      if (it.is_sensitive) throw "ai_sensitive";
      if (!db.config.ai_base_url || !db.config.ai_model) throw "ai_not_configured";
      if (e2e.failNextAi) {
        const code = e2e.failNextAi;
        e2e.failNextAi = null;
        throw code;
      }
      return e2e.aiReply ?? `${args.action}: ${it.plain_text ?? it.ocr_text ?? ""}`;
    }
    case "backup_status":
      return { password_set: db.backupPassword !== "", last_ms: db.backupLast, last_error: null };
    case "set_backup_password": {
      const password = String(args.password ?? "");
      if ([...password].length < 8) throw "password too short";
      db.backupPassword = password;
      save();
      return null;
    }
    case "backup_now": {
      if (!db.config.backup_dir) throw "backup_no_dir";
      if (!db.backupPassword) throw "backup_no_password";
      const path = `${db.config.backup_dir}/movo-backup-${db.backups.length + 1}.movobak`;
      const items = activeItems().filter((it) => !it.is_sensitive).map((it) => ({ ...it }));
      db.backups.push({ path, password: db.backupPassword, items });
      db.backupLast = Date.now();
      save();
      return path;
    }
    case "restore_backup": {
      const file = db.backups.find((b) => b.path === args.path);
      if (!file) throw new Error("no such file");
      const password = (args.password as string | null) || db.backupPassword;
      if (!password) throw "backup_no_password";
      if (password !== file.password) throw "backup_wrong_password";
      // A merge: items already here (live or deleted) are left alone.
      let added = 0;
      for (const it of file.items) {
        if (db.items.some((row) => row.id === it.id)) continue;
        db.items.push({ ...it });
        added += 1;
      }
      save();
      if (added) emit("clip-added");
      return added;
    }
    case "add_snippet": {
      const text = String(args.text ?? "").trim();
      if (!text) throw new Error("empty snippet");
      const abbrev = checkAbbrev(String(args.abbrev ?? ""), null);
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
          label: String(args.label ?? "").trim(),
          abbrev,
        });
      }
      save();
      return null;
    }
    case "pin_is_set":
      return new Promise((r) => setTimeout(() => r(db.pin.length > 0), e2e.pinDelayMs));
    case "set_pin": {
      const pin = String(args.pin ?? "").trim();
      if (pin && !pinOk(pin)) throw new Error("pin must be 4 or more digits");
      db.pin = pin;
      save();
      return null;
    }
    case "verify_pin": {
      const ok = !db.pin || String(args.pin ?? "").trim() === db.pin;
      return new Promise((r) => setTimeout(() => r(ok), e2e.pinDelayMs));
    }
    case "get_config":
      return db.config;
    case "set_config": {
      if (e2e.failNextConfig) {
        e2e.failNextConfig = false;
        throw new Error("disk full");
      }
      const config = args.config as Config;
      db.config = {
        hotkey: config.hotkey ?? null,
        excluded_apps: [...(config.excluded_apps ?? [])],
        max_items: toLimit(config.max_items),
        retention_days: toLimit(config.retention_days),
        sensitive_ttl_minutes: toLimit(config.sensitive_ttl_minutes),
        ocr_enabled: config.ocr_enabled ?? true,
        expander_enabled: config.expander_enabled ?? false,
        ai_base_url: config.ai_base_url ?? "",
        ai_model: config.ai_model ?? "",
        backup_dir: config.backup_dir ?? null,
        backup_interval_hours: toLimit(config.backup_interval_hours),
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
      // A test can pretend to be another OS (Windows-only settings).
      return localStorage.getItem("movo-e2e-os") ?? "linux";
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
