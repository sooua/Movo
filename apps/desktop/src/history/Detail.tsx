import { useMemo, useState } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { Braces, Copy, CornerDownLeft, ExternalLink, Eye, EyeOff, Files, FolderOpen, Lock, Mail, Pencil, Pin, Sparkles, Star, Tag, Trash2, Type } from "lucide-react";
import Badge from "../components/arc/badge/badge";
import { Button } from "../components/arc/button/button";
import { Kbd } from "../components/arc/kbd/kbd";
import { motionTokens } from "../components/arc/motion-tokens";
import type { Key, Tr } from "../i18n";
import { relTime } from "../lib/format";
import { analyze, appName, maskSecret } from "../lib/smart";
import type { Item } from "../lib/types";
import { IconButton } from "../ui/IconButton";
import { Highlight } from "./Highlight";
import { ImagePreview } from "./images";

const KIND_KEY: Record<Item["kind"], Key> = { text: "kind_text", url: "kind_url", image: "kind_image", files: "kind_files" };

/** What the detail panel can ask the app to do with an item. */
export interface ItemActions {
  paste: (it: Item, plain?: boolean) => void;
  copy: (it: Item) => void;
  edit: (it: Item) => void;
  group: (it: Item) => void;
  star: (id: string) => void;
  pin: (id: string) => void;
  del: (id: string) => void;
  copyText: (text: string) => void;
  open: (url: string) => void;
  /** Open a copied file, or show it selected in its folder. */
  openPath: (path: string, reveal: boolean) => void;
  /** Run an AI action; absent while AI isn't set up. */
  ai?: (it: Item) => void;
}

const icon = { size: 15, strokeWidth: 1.75, "aria-hidden": true } as const;

interface DetailProps {
  tr: Tr;
  actions: ItemActions;
  /** A paste is in flight; a second one would be ignored, so say so. */
  pasteBusy: boolean;
  platform: "mac" | "pc";
  /** Search words to mark in the text. */
  terms: string[];
}

/** "C:\a\b.pdf" -> ["C:\a\", "b.pdf"]: the name stands out, the folder stays quiet. */
function splitPath(path: string): [string, string] {
  const cut = Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/")) + 1;
  return [path.slice(0, cut), path.slice(cut)];
}

function ItemDetail({ item, tr, actions, pasteBusy, platform, terms }: DetailProps & { item: Item }) {
  const smart = useMemo(() => analyze(item), [item]);
  // JSON reads formatted by default; the raw text is one click away.
  const [pretty, setPretty] = useState(true);
  // Secrets stay masked until asked for; a new selection masks again.
  const [revealed, setRevealed] = useState(false);
  const masked = item.is_sensitive && !revealed;
  const source = appName(item.source_app);
  const text = item.plain_text ?? item.preview_text;
  const editable = item.kind === "text" || item.kind === "url";

  return (
    <>
      <div className="detailMeta">
        <Badge size="sm">{tr(KIND_KEY[item.kind])}</Badge>
        {item.has_html && <Badge size="sm" color="violet">{tr("rich_text")}</Badge>}
        {item.label && (
          <Badge size="sm" outline icon={<Tag size={11} aria-hidden="true" />}>
            {item.label}
          </Badge>
        )}
        {item.abbrev && (
          <Badge size="sm" outline aria-label={`${tr("abbrev")} ${item.abbrev}`}>
            {item.abbrev}
          </Badge>
        )}
        {item.is_sensitive && (
          <Badge size="sm" tone="warning" icon={<Lock size={11} aria-hidden="true" />}>
            {tr("sensitive")}
          </Badge>
        )}
        {smart.color && <span className="swatch" style={{ background: smart.color }} aria-hidden="true" />}
        <span className="detailFacts">
          {source && <span>{source}</span>}
          {!item.has_image && (
            <span>
              {text.length} {tr("chars")}
            </span>
          )}
          <span>{relTime(item.updated_at, tr)}</span>
        </span>
      </div>

      <div className="detailBody">
        {item.has_image ? (
          <>
            <ImagePreview id={item.id} />
            {item.ocr_text && (
              <section className="ocrBlock" aria-label={tr("ocr_text")}>
                <div className="ocrHead">
                  <span>{tr("ocr_text")}</span>
                  <Button variant="ghost" size="sm" onClick={() => actions.copyText(item.ocr_text!)}>
                    <Copy {...icon} />
                    {tr("copy_text")}
                  </Button>
                </div>
                <p>
                  <Highlight text={item.ocr_text} terms={terms} />
                </p>
              </section>
            )}
          </>
        ) : item.kind === "files" ? (
          <ul className="fileList">
            {text
              .split("\n")
              .filter((p) => p.trim())
              .map((path, i) => {
                const [dir, name] = splitPath(path.trim());
                return (
                  <li key={i}>
                    <Files size={14} strokeWidth={1.75} aria-hidden="true" />
                    <span className="filePath" title={path}>
                      <span className="fileName">{name || dir}</span>
                      {name && <span className="fileDir">{dir}</span>}
                    </span>
                    <IconButton label={tr("open_file")} side="top" onClick={() => actions.openPath(path.trim(), false)} data-testid="open-file">
                      <ExternalLink {...icon} />
                    </IconButton>
                    <IconButton label={tr("show_in_folder")} side="top" onClick={() => actions.openPath(path.trim(), true)} data-testid="reveal-file">
                      <FolderOpen {...icon} />
                    </IconButton>
                  </li>
                );
              })}
          </ul>
        ) : masked ? (
          <span className="maskedText">{maskSecret(text, item.secret_kind)}</span>
        ) : pretty && smart.json ? (
          <pre className="codeBlock">
            <Highlight text={smart.json} terms={terms} />
          </pre>
        ) : smart.code || smart.json ? (
          <pre className="codeBlock">
            <Highlight text={text} terms={terms} />
          </pre>
        ) : (
          <Highlight text={text} terms={terms} />
        )}
      </div>

      {(smart.url || smart.email || smart.json || item.is_sensitive) && (
        <div className="smartActions">
          {item.is_sensitive && (
            <Button variant="secondary" size="sm" aria-pressed={revealed} onClick={() => setRevealed((r) => !r)} data-testid="reveal">
              {revealed ? <EyeOff {...icon} /> : <Eye {...icon} />}
              {tr(revealed ? "conceal" : "reveal")}
            </Button>
          )}
          {smart.url && (
            <Button variant="secondary" size="sm" onClick={() => actions.open(smart.url!)} data-testid="open-link">
              <ExternalLink {...icon} />
              {tr("open_link")}
            </Button>
          )}
          {smart.email && (
            <Button variant="secondary" size="sm" onClick={() => actions.open(`mailto:${smart.email}`)}>
              <Mail {...icon} />
              {tr("send_email")}
            </Button>
          )}
          {smart.json && (
            <Button variant="secondary" size="sm" aria-pressed={pretty} onClick={() => setPretty((p) => !p)} data-testid="format-json">
              <Braces {...icon} />
              {tr(pretty ? "show_raw" : "format_json")}
            </Button>
          )}
          {smart.json && pretty && (
            <Button variant="secondary" size="sm" onClick={() => actions.copyText(smart.json!)}>
              <Copy {...icon} />
              {tr("copy_formatted")}
            </Button>
          )}
        </div>
      )}

      <div className="detailActions">
        <Button variant="primary" size="sm" disabled={pasteBusy} onClick={() => actions.paste(item)} data-testid="paste">
          <CornerDownLeft {...icon} />
          {tr("hint_paste")}
        </Button>
        {item.has_html && (
          <Button variant="secondary" size="sm" onClick={() => actions.paste(item, true)} data-testid="paste-plain">
            <Type {...icon} />
            {tr("paste_plain")}
          </Button>
        )}
        <Button
          variant="secondary"
          size="sm"
          aria-keyshortcuts="Control+C Meta+C"
          onClick={() => actions.copy(item)}
          data-testid="copy"
        >
          <Copy {...icon} />
          {tr("copy")}
          <Kbd keys={["mod", "C"]} size="sm" platform={platform} className="btnKbd" />
        </Button>
        {editable && (
          <Button variant="secondary" size="sm" onClick={() => actions.edit(item)} data-testid="edit">
            <Pencil {...icon} />
            {tr("edit")}
          </Button>
        )}
        {actions.ai && !item.is_sensitive && (item.plain_text || item.ocr_text) && (
          <Button variant="secondary" size="sm" onClick={() => actions.ai?.(item)} data-testid="ai">
            <Sparkles {...icon} />
            {tr("ai")}
          </Button>
        )}
        <span className="spacer" />
        <IconButton label={tr(item.is_favorite ? "unfavorite" : "favorite")} side="top" aria-pressed={item.is_favorite} onClick={() => actions.star(item.id)}>
          <Star {...icon} fill={item.is_favorite ? "currentColor" : "none"} />
        </IconButton>
        <IconButton label={tr(item.is_pinned ? "unpin" : "pin")} side="top" aria-pressed={item.is_pinned} onClick={() => actions.pin(item.id)}>
          <Pin {...icon} fill={item.is_pinned ? "currentColor" : "none"} />
        </IconButton>
        <IconButton label={tr("group_title")} side="top" onClick={() => actions.group(item)} data-testid="set-group">
          <Tag {...icon} />
        </IconButton>
        <IconButton label={tr("delete")} side="top" className="dangerIcon" onClick={() => actions.del(item.id)} data-testid="delete">
          <Trash2 {...icon} />
        </IconButton>
      </div>
    </>
  );
}

/** The selected item in full, with its actions. A new selection crossfades in. */
export function Detail({
  item,
  hint = true,
  summon,
  ...props
}: DetailProps & {
  item: Item | undefined;
  hint?: boolean;
  /** Changes each time the window is shown or hidden, which masks a revealed secret again. */
  summon: number;
}) {
  const { tr } = props;
  const reduce = useReducedMotion();
  return (
    <AnimatePresence mode="popLayout" initial={false}>
      {item ? (
        <motion.div
          key={item.id}
          className="detail"
          initial={reduce ? { opacity: 0 } : { opacity: 0, y: 6, filter: `blur(${motionTokens.blur.subtle}px)` }}
          animate={{ opacity: 1, y: 0, filter: "blur(0px)" }}
          exit={{ opacity: 0, transition: { duration: motionTokens.duration.instant } }}
          transition={{ duration: motionTokens.duration.fast, ease: [...motionTokens.ease.enter] }}
        >
          <ItemDetail key={summon} item={item} {...props} />
        </motion.div>
      ) : (
        <motion.div
          key="empty"
          className="detailEmpty"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0, transition: { duration: motionTokens.duration.instant } }}
        >
          {hint && tr("empty_detail")}
        </motion.div>
      )}
    </AnimatePresence>
  );
}
