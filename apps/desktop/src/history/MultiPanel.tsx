import { motion, useReducedMotion } from "motion/react";
import { Copy, ListOrdered, Merge, Trash2, X } from "lucide-react";
import { Button } from "../components/arc/button/button";
import { Kbd } from "../components/arc/kbd/kbd";
import { motionTokens } from "../components/arc/motion-tokens";
import { fill, type Tr } from "../i18n";
import { maskSecret, mergedText } from "../lib/smart";
import type { Item } from "../lib/types";

/** Actions for several selected items at once. */
export function MultiPanel({
  tr,
  items,
  platform,
  onQueue,
  onMergePaste,
  onMergeCopy,
  onDelete,
  onClear,
}: {
  tr: Tr;
  items: Item[];
  platform: "mac" | "pc";
  onQueue: () => void;
  onMergePaste: () => void;
  onMergeCopy: () => void;
  onDelete: () => void;
  onClear: () => void;
}) {
  const reduce = useReducedMotion();
  const canMerge = mergedText(items) !== "";
  const [before, after] = tr("paste_queue_desc").split("{key}");
  return (
    <motion.div
      className="detail multi"
      initial={reduce ? { opacity: 0 } : { opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: motionTokens.duration.fast, ease: [...motionTokens.ease.enter] }}
      data-testid="multi-panel"
    >
      <div className="detailHead">
        <h2 className="multiTitle detailMeta">{fill(tr("selected_n"), { n: items.length })}</h2>
        <span className="spacer" />
        <Button variant="ghost" size="sm" onClick={onClear}>
          <X size={15} strokeWidth={1.75} aria-hidden="true" />
          {tr("clear_selection")}
        </Button>
      </div>
      <ol className="multiList">
        {items.map((it) => (
          <li key={it.id}>{it.has_image ? `[${tr("kind_image")}]` : it.is_sensitive ? maskSecret(it.preview_text, it.secret_kind) : it.preview_text}</li>
        ))}
      </ol>
      <p className="multiHint">
        {before}
        <Kbd keys={["mod", "V"]} size="sm" platform={platform} />
        {after}
      </p>
      <div className="detailActions">
        <Button variant="primary" size="sm" onClick={onQueue} data-testid="paste-queue">
          <ListOrdered size={15} strokeWidth={1.75} aria-hidden="true" />
          {tr("paste_queue")}
        </Button>
        <Button variant="secondary" size="sm" disabled={!canMerge} onClick={onMergePaste}>
          <Merge size={15} strokeWidth={1.75} aria-hidden="true" />
          {tr("merge_paste")}
        </Button>
        <Button variant="secondary" size="sm" disabled={!canMerge} onClick={onMergeCopy}>
          <Copy size={15} strokeWidth={1.75} aria-hidden="true" />
          {tr("merge_copy")}
        </Button>
        <span className="spacer" />
        <Button variant="danger" size="sm" onClick={onDelete} data-testid="delete-many">
          <Trash2 size={15} strokeWidth={1.75} aria-hidden="true" />
          {tr("delete")}
        </Button>
      </div>
    </motion.div>
  );
}
