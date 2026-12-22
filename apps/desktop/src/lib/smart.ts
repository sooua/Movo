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
  /** Looks like source code: shown in a monospace font, lines kept as they are. */
  code?: boolean;
}

/** Shapes prose doesn't take: line endings, indents, arrows, imports, SQL. */
const CODE_LINE =
  /[;{}]\s*$|^\s{2,}\S|=>|^\s*(#include\b|import [\w.]+$|from \S+ import\b|package [\w.]+$|(SELECT|FROM|WHERE)\s)/;
/** Keywords that are also English words only count next to code punctuation. */
const KEYWORD_LINE =
  /^\s*(import|export|const|let|var|function|def|class|return|if|for|while|fn|pub|use|public|private)\b.*([=(){}[\];]|::|:\s*$)/;

/** Most non-blank lines read like code. A single line never counts. */
export function looksLikeCode(text: string): boolean {
  const lines = text.split("\n").filter((l) => l.trim());
  if (lines.length < 2) return false;
  return lines.filter((l) => CODE_LINE.test(l) || KEYWORD_LINE.test(l)).length / lines.length >= 0.5;
}

/** The CSS colour a text is, if it is one. */
export function colorOf(text: string): string | undefined {
  const t = text.trim();
  return COLOR_RE.test(t) && CSS.supports("color", t) ? t : undefined;
}

export function analyze(item: Item): Smart {
  if (item.kind !== "text" && item.kind !== "url") return {};
  const text = (item.plain_text ?? item.preview_text).trim();
  if (!text || text.length > 200_000) return {};
  const out: Smart = {};
  if (URL_RE.test(text)) out.url = text;
  else if (EMAIL_RE.test(text)) out.email = text;
  out.color = colorOf(text);
  if (/^[[{]/.test(text)) {
    try {
      const v: unknown = JSON.parse(text);
      if (v && typeof v === "object") out.json = JSON.stringify(v, null, 2);
    } catch {
      // Not JSON.
    }
  }
  if (!out.json && looksLikeCode(text)) out.code = true;
  return out;
}

/** "Code.exe" -> "Code", "com.microsoft.VSCode" -> "VSCode". */
export function appName(source: string | null): string | null {
  if (!source || source === "snippet") return null;
  const base = source.replace(/\.exe$/i, "");
  return /^[a-z0-9-]+(\.[a-z0-9-]+){2,}$/i.test(base) ? base.split(".").pop()! : base;
}

/**
 * A secret as it is shown on screen: a password is all dots; a long key keeps
 * its recognisable prefix and last four characters ("sk-live-••••••F6gH").
 * Paste and copy still use the real value.
 */
export function maskSecret(text: string, kind: string): string {
  const t = text.trim();
  if (kind === "password" || t.length < 20) return "••••••••";
  return `${t.slice(0, 8)}••••••${t.slice(-4)}`;
}

/** What an image row says: the first line read from it, else its size. */
export function imageCaption(item: Item, imageWord: string): string {
  const line = item.ocr_text
    ?.split("\n")
    .find((l) => l.trim())
    ?.trim();
  if (line) return line;
  const size = item.preview_text.match(/\d+\s*×\s*\d+/)?.[0];
  return size ? `${imageWord} ${size}` : imageWord;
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
