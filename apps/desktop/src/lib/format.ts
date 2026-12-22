import type { KeyboardEvent } from "react";
import { fill, type Tr } from "../i18n";

/** Calendar days between two times: 0 for today, 1 for yesterday. */
export function daysAgo(ms: number, now = Date.now()): number {
  const day = (t: number) => new Date(t).setHours(0, 0, 0, 0);
  return Math.round((day(now) - day(ms)) / 86_400_000);
}

/** Midnight `days` calendar days before today. */
export function dayStart(days: number, now = Date.now()): number {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - days);
  return d.getTime();
}

/**
 * How long ago, in the UI language: "刚刚 / 5 分钟前 / 3 小时前 / 昨天 / 4 天前",
 * then a short date. "Yesterday" goes by the calendar, not by 24 hours.
 */
export function relTime(ms: number, tr: Tr, now = Date.now()): string {
  const s = Math.max(0, Math.floor((now - ms) / 1000));
  if (s < 60) return tr("rel_now");
  if (s < 3600) return fill(tr("rel_min"), { n: Math.floor(s / 60) });
  const days = daysAgo(ms, now);
  if (days <= 0) return fill(tr("rel_hour"), { n: Math.floor(s / 3600) });
  if (days === 1) return tr("rel_yesterday");
  if (days < 7) return fill(tr("rel_day"), { n: days });
  const then = new Date(ms);
  return then.toLocaleDateString(tr("date_locale"), {
    month: "short",
    day: "numeric",
    ...(then.getFullYear() === new Date(now).getFullYear() ? {} : { year: "numeric" }),
  });
}

/** Time of day, for rows whose heading already gives the day. */
export function clockTime(ms: number, tr: Tr): string {
  return new Date(ms).toLocaleTimeString(tr("date_locale"), { hour: "2-digit", minute: "2-digit" });
}

export function formatBytes(n: number): string {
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

// Build a Tauri accelerator from a keydown. `CommandOrControl` maps to ⌘/Ctrl
// per OS on the Rust side. Requires a modifier + a letter/digit/F-key.
export function accelFromEvent(e: KeyboardEvent): string | null {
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
  else return null;
  return [...mods, key].join("+");
}

/** A Tauri accelerator as Arc Kbd key tokens ("mod", "alt", "shift", "v"). */
export function accelKeys(accel: string): string[] {
  return accel.split("+").map((p) => (p === "CommandOrControl" ? "mod" : p.toLowerCase()));
}

export function prettyAccel(accel: string, os: string): string {
  const mac = os === "macos";
  const parts = accel.split("+").map((p) => {
    if (p === "CommandOrControl") return mac ? "⌘" : "Ctrl";
    if (p === "Alt") return mac ? "⌥" : "Alt";
    if (p === "Shift") return mac ? "⇧" : "Shift";
    return p;
  });
  return parts.join(mac ? " " : " + ");
}
