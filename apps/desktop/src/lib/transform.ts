// Text changes offered in the edit dialog. All of them run on this device.

/** Drop blank lines around the text and spaces at the end of each line. */
export function trimText(text: string): string {
  return text
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .trim();
}

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const WIDE_PUNCTUATION = /[\u3000-\u303f\uff00-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65]/;

/** Chinese and Japanese run on without a space; other scripts need one. */
function needsSpace(before: string, after: string): boolean {
  if (WIDE_PUNCTUATION.test(before) || WIDE_PUNCTUATION.test(after)) return false;
  return !(CJK.test(before) && CJK.test(after));
}

const LIST_ITEM = /^(?:[-*+•·▪◦]|\d{1,3}[.)])\s/;

/** Join the lines of each paragraph into one. Blank lines still split paragraphs, and list items keep their own line. */
export function joinLines(text: string): string {
  const paragraphs: string[] = [];
  let parts: string[] = [];
  let last = "";
  const end = () => {
    if (parts.length) paragraphs.push(parts.join(""));
    parts = [];
  };
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) {
      end();
      continue;
    }
    const first = String.fromCodePoint(line.codePointAt(0)!);
    if (parts.length && LIST_ITEM.test(line)) parts.push("\n");
    else if (parts.length && needsSpace(last, first)) parts.push(" ");
    parts.push(line);
    last = [...line.slice(-2)].pop()!;
  }
  end();
  return paragraphs.join("\n\n");
}

export const upperCase = (text: string) => text.toUpperCase();
export const lowerCase = (text: string) => text.toLowerCase();

/** "hello WORLD" -> "Hello World". */
export function titleCase(text: string): string {
  return text.replace(/\p{L}[\p{L}\p{M}\p{N}'’]*/gu, (word) => word.toLowerCase().replace(/^./u, (c) => c.toUpperCase()));
}

const BLOCKS =
  "address,article,aside,blockquote,dd,details,div,dl,dt,fieldset,figcaption,figure,footer,form,h1,h2,h3,h4,h5,h6,header,hr,li,main,nav,ol,p,pre,section,summary,table,ul";
const BLOCK_TAGS = new Set(BLOCKS.toUpperCase().split(","));
const SKIPPED = new Set(["HEAD", "SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "SVG", "TITLE", "META", "LINK"]);

/** Marks already open around the text, so nested tags don't repeat them. */
interface Marks {
  bold?: boolean;
  italic?: boolean;
}

/** Convert copied HTML to Markdown. "" when there is no text in it. */
export function htmlToMarkdown(html: string): string {
  // A DOMParser document is inert: no scripts run and no images load.
  const doc = new DOMParser().parseFromString(html, "text/html");
  return blocksOf(doc.body, {}).join("\n\n");
}

const isElement = (node: Node): node is HTMLElement => node.nodeType === Node.ELEMENT_NODE;
const tagOf = (el: Element) => el.tagName.toUpperCase();
const isSkipped = (el: HTMLElement) => SKIPPED.has(tagOf(el)) || el.style?.display === "none";
/** Code editors copy a <div style="white-space: pre"> instead of a <pre>. */
const isCode = (el: HTMLElement) => tagOf(el) === "PRE" || (tagOf(el) === "DIV" && el.style.whiteSpace === "pre");

/** The Markdown blocks (paragraphs, lists, tables…) inside an element. */
function blocksOf(parent: Element, marks: Marks): string[] {
  const out: string[] = [];
  let run = "";
  const flush = () => {
    out.push(...paragraphs(run));
    run = "";
  };
  for (const node of parent.childNodes) {
    if (!isElement(node)) {
      run += inline(node, marks);
    } else if (!isSkipped(node)) {
      const tag = tagOf(node);
      if (BLOCK_TAGS.has(tag) || node.querySelector(BLOCKS)) {
        flush();
        out.push(...block(node, tag, marks));
      } else {
        run += inline(node, marks);
      }
    }
  }
  flush();
  return out;
}

function block(el: HTMLElement, tag: string, marks: Marks): string[] {
  if (isCode(el)) return codeBlock(el);
  if (/^H[1-6]$/.test(tag)) {
    // Headings are bold already.
    const text = blocksOf(el, { ...marks, bold: true }).join(" ").replace(/\s*\n\s*/g, " ");
    return text ? [`${"#".repeat(Number(tag[1]))} ${text}`] : [];
  }
  if (tag === "HR") return ["---"];
  if (tag === "UL" || tag === "OL") return list(el, tag === "OL", marks);
  if (tag === "TABLE") return table(el as HTMLTableElement, marks);
  if (tag === "BLOCKQUOTE") {
    const text = blocksOf(el, marks).join("\n\n");
    return text ? [text.split("\n").map((line) => (line ? `> ${line}` : ">")).join("\n")] : [];
  }
  return blocksOf(el, marks);
}

/** Tidy a run of inline Markdown: "\n" stands for <br>, and two of them split it. */
function paragraphs(run: string): string[] {
  return run
    .replace(/\*{4}/g, "") // **a****b** -> **ab**
    .split("\n")
    .map((line) => escapeLineStart(line.replace(/ {2,}/g, " ").trim()))
    .join("\n")
    .split(/\n{2,}/)
    .map((text) => text.replace(/^\n|\n$/g, "").replace(/\n/g, "  \n"))
    .filter(Boolean);
}

/** Keep text such as "1. " or "# " at the start of a line from becoming a list or heading. */
function escapeLineStart(line: string): string {
  return line
    .replace(/^(#{1,6}\s|[-+]\s|>|-{3,}$|={3,}$)/, "\\$1")
    .replace(/^(\d+)([.)]\s)/, "$1\\$2");
}

const isWord = (c: string | undefined) => c != null && /[\p{L}\p{N}]/u.test(c);

/**
 * Escape only what Markdown would read as formatting, so plain text stays
 * readable. The look-ahead for "](" is short to keep long runs of "[" fast.
 */
function escapeText(text: string): string {
  return text.replace(/\\(?=[!-/:-@[-`{-~])|[`*_]|\[(?=[^\]]{0,200}\]\()|<(?=[a-z/!?])/gi, (c, at: number) => {
    const before = text[at - 1];
    const after = text[at + 1];
    if (c === "_" && isWord(before) && isWord(after)) return c; // snake_case
    if (c === "*" && before === " " && after === " ") return c; // 2 * 3
    return `\\${c}`;
  });
}

function inline(node: Node, marks: Marks): string {
  if (node.nodeType === Node.TEXT_NODE) return escapeText((node as Text).data.replace(/[ \t\r\n\f\u00a0]+/g, " "));
  if (!isElement(node) || isSkipped(node)) return "";
  const tag = tagOf(node);
  if (tag === "BR") return "\n";
  if (tag === "IMG") return image(node as HTMLImageElement);
  if (tag === "INPUT") return node.getAttribute("type") === "checkbox" ? (node.hasAttribute("checked") ? "[x] " : "[ ] ") : "";
  if (tag === "CODE" || tag === "KBD" || tag === "SAMP" || tag === "TT") return codeSpan(node.textContent ?? "");

  const { fontWeight, fontStyle } = node.style;
  // Google Docs wraps everything in <b style="font-weight: normal">.
  const bold = fontWeight ? /^bold|^[6-9]00$/.test(fontWeight) : tag === "B" || tag === "STRONG";
  const italic = fontStyle ? fontStyle === "italic" : tag === "I" || tag === "EM";
  const inner = { bold: marks.bold || bold, italic: marks.italic || italic };
  let text = "";
  for (const child of node.childNodes) text += inline(child, inner);

  if (tag === "DEL" || tag === "S" || tag === "STRIKE") text = wrap(text, "~~");
  if (italic && !marks.italic) text = wrap(text, "*");
  if (bold && !marks.bold) text = wrap(text, "**");
  return tag === "A" ? link(node, text) : text;
}

/** Put marks right against the text: Markdown ignores "** bold **". */
function wrap(text: string, mark: string): string {
  return text
    .split("\n")
    .map((line) => {
      const inner = line.trim();
      if (!inner) return line;
      const start = line.indexOf(inner);
      return `${line.slice(0, start)}${mark}${inner}${mark}${line.slice(start + inner.length)}`;
    })
    .join("\n");
}

const isWebUrl = (url: string) => /^(https?|mailto|tel|ftp):/i.test(url);
const escapeUrl = (url: string) => url.trim().replace(/\s/g, "%20").replace(/\(/g, "%28").replace(/\)/g, "%29");

function link(el: HTMLElement, text: string): string {
  const url = el.getAttribute("href")?.trim() ?? "";
  if (!isWebUrl(url) || !text.trim()) return text;
  if (el.textContent?.trim() === url) return url;
  return `[${text.trim().replace(/\n/g, " ")}](${escapeUrl(url)})`;
}

/** Embedded images (data: URLs) would flood the text, so only linked ones stay. */
function image(el: HTMLImageElement): string {
  const url = el.getAttribute("src")?.trim() ?? "";
  const alt = (el.getAttribute("alt") ?? "").replace(/[\s[\]]+/g, " ").trim();
  return /^https?:/i.test(url) ? `![${alt}](${escapeUrl(url)})` : escapeText(alt);
}

/** A run of backticks longer than any inside the code. */
function fenceFor(code: string, least: number): string {
  const longest = (code.match(/`+/g) ?? []).reduce((n, run) => Math.max(n, run.length), 0);
  return "`".repeat(Math.max(least, longest + 1));
}

function codeSpan(raw: string): string {
  const code = raw.replace(/\s+/g, " ");
  if (!code.trim()) return code;
  const fence = fenceFor(code, 1);
  const pad = code.startsWith("`") || code.endsWith("`") ? " " : "";
  return `${fence}${pad}${code}${pad}${fence}`;
}

function codeBlock(el: HTMLElement): string[] {
  let code = "";
  const newLine = () => {
    if (code && !code.endsWith("\n")) code += "\n";
  };
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) code += (node as Text).data;
    else if (isElement(node) && !isSkipped(node)) {
      if (tagOf(node) === "BR") code += "\n";
      else {
        const own = BLOCK_TAGS.has(tagOf(node));
        if (own) newLine();
        node.childNodes.forEach(walk);
        if (own) newLine();
      }
    }
  };
  el.childNodes.forEach(walk);
  code = code.replace(/\u00a0/g, " ").replace(/\r\n?/g, "\n").replace(/^\n+/, "").trimEnd();
  if (!code) return [];
  const names = `${el.className} ${el.querySelector("code")?.className ?? ""}`;
  const lang = /(?:^|\s)(?:language|lang)-([\w+#-]+)/.exec(names)?.[1] ?? "";
  const fence = fenceFor(code, 3);
  return [`${fence}${lang}\n${code}\n${fence}`];
}

const isListText = (text: string) => /^(- |\d+\. )/.test(text);

function list(el: HTMLElement, ordered: boolean, marks: Marks): string[] {
  const lines: string[] = [];
  let n = Number(el.getAttribute("start") ?? 1) || 1;
  let indent = "  ";
  const push = (text: string) => lines.push(text.replace(/\n(?=[^\n])/g, `\n${indent}`));
  for (const child of el.children) {
    const tag = tagOf(child);
    if (tag === "UL" || tag === "OL") {
      // Some apps put a nested list next to its item instead of inside it.
      for (const nested of list(child as HTMLElement, tag === "OL", marks)) push(lines.length ? indent + nested : nested);
      continue;
    }
    const parts = blocksOf(child, marks);
    if (!parts.length) continue;
    const marker = ordered ? `${n++}. ` : "- ";
    indent = " ".repeat(marker.length);
    push(marker + parts.reduce((text, part) => `${text}${isListText(part) ? "\n" : "\n\n"}${part}`));
  }
  return lines.length ? [lines.join("\n")] : [];
}

function table(el: HTMLTableElement, marks: Marks): string[] {
  const rows = [...el.rows];
  const width = Math.max(0, ...rows.map((row) => row.cells.length));
  // One column, or a table in a table, is page layout and not data.
  if (width < 2 || el.querySelector("table")) return rows.flatMap((row) => [...row.cells].flatMap((cell) => blocksOf(cell, marks)));
  const grid = rows.map((row) =>
    [...row.cells].flatMap((cell) => {
      const inner = tagOf(cell) === "TH" ? { ...marks, bold: true } : marks;
      const text = blocksOf(cell, inner).join(" ").replace(/\s*\n\s*/g, " ").replace(/\|/g, "\\|");
      return [text, ...Array<string>(Math.min(cell.colSpan, 50) - 1).fill("")];
    }),
  );
  const columns = Math.max(...grid.map((row) => row.length));
  const filled = grid.filter((row) => row.some(Boolean));
  if (!filled.length) return [];
  const line = (cells: string[]) => `| ${Array.from({ length: columns }, (_, i) => cells[i] ?? "").join(" | ")} |`;
  return [[line(filled[0]), line(Array<string>(columns).fill("---")), ...filled.slice(1).map(line)].join("\n")];
}
