// Recognise what a copied text is, so the detail panel can offer the action
// that fits it (open a link, show a colour, format JSON), and fill snippet
// variables at paste time.

import type { Item } from "./types";

const URL_RE = /^https?:\/\/\S+$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const COLOR_RE = /^(#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})|(?:rgba?|hsla?|oklch|oklab)\([^)]*\))$/i;

export interface Smart {
  url?: string;
  email?: string;
  color?: string;
  /** Pretty-printed JSON, when the text parses as an object or array. */
  json?: string;
}

export function analyze(item: Item): Smart {
  if (item.kind !== "text" && item.kind !== "url") return {};
  const text = (item.plain_text ?? item.preview_text).trim();
  if (!text || text.length > 200_000) return {};
  const out: Smart = {};
  if (URL_RE.test(text)) out.url = text;
  else if (EMAIL_RE.test(text)) out.email = text;
  if (COLOR_RE.test(text) && CSS.supports("color", text)) out.color = text;
  if (/^[[{]/.test(text)) {
    try {
      const v: unknown = JSON.parse(text);
      if (v && typeof v === "object") out.json = JSON.stringify(v, null, 2);
    } catch {
      // Not JSON.
    }
  }
  return out;
}

/** "Code.exe" -> "Code", "com.microsoft.VSCode" -> "VSCode". */
export function appName(source: string | null): string | null {
  if (!source || source === "snippet") return null;
  const base = source.replace(/\.exe$/i, "");
  return /^[a-z0-9-]+(\.[a-z0-9-]+){2,}$/i.test(base) ? base.split(".").pop()! : base;
}

export const isSnippet = (it: Item) => it.source_app === "snippet";

const VAR_RE = /\{(date|time|datetime|clipboard)\}/g;

export const hasVariables = (text: string) => /\{(date|time|datetime|clipboard)\}/.test(text);

/** Fill {date} {time} {datetime} {clipboard} with the current values. */
export function expandVariables(text: string, clipboard: string, now = new Date()): string {
  const date = now.toLocaleDateString();
  const time = now.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const values: Record<string, string> = { date, time, datetime: `${date} ${time}`, clipboard };
  return text.replace(VAR_RE, (_, k: string) => values[k]);
}

/** Text of the given items joined for a merged paste; images are skipped. */
export function mergedText(items: Item[]): string {
  return items
    .map((it) => it.plain_text ?? (it.has_image ? it.ocr_text : it.preview_text))
    .filter((t): t is string => !!t)
    .join("\n");
}
