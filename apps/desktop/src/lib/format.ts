import type { KeyboardEvent } from "react";

export function relTime(ms: number): string {
  const s = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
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
