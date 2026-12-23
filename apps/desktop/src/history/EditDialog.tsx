import { useEffect, useRef, useState } from "react";
import { Alert } from "../components/arc/alert/alert";
import { Button } from "../components/arc/button/button";
import { Dialog, DialogContent } from "../components/arc/dialog/dialog";
import { Textarea } from "../components/arc/textarea/textarea";
import type { Key, Tr } from "../i18n";
import { htmlToMarkdown, joinLines, lowerCase, titleCase, trimText, upperCase } from "../lib/transform";

const TRANSFORMS: { label: Key; run: (text: string) => string }[] = [
  { label: "tf_trim", run: trimText },
  { label: "tf_join", run: joinLines },
  { label: "tf_upper", run: upperCase },
  { label: "tf_lower", run: lowerCase },
  { label: "tf_title", run: titleCase },
];

/** Edit an item's text for one paste; the stored item is left as it was. */
export function EditDialog({
  tr,
  text,
  loadHtml,
  onClose,
  onPaste,
  onCopy,
  onSaveSnippet,
}: {
  tr: Tr;
  /** Text to edit; null keeps the dialog closed. */
  text: string | null;
  /** Gets the item's formatted version; absent when it has none. */
  loadHtml?: () => Promise<string | null>;
  onClose: () => void;
  onPaste: (text: string) => void;
  onCopy: (text: string) => Promise<void>;
  onSaveSnippet: (text: string) => Promise<void>;
}) {
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState<"copy" | "save" | null>(null);
  // Changes made by the buttons, newest last. Setting the text from code clears
  // the field's own undo history, so these are undone here.
  const [undo, setUndo] = useState<{ before: string; after: string }[]>([]);
  const [failed, setFailed] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  // Which opening of the dialog this is; formatting that arrives late is dropped.
  const opening = useRef(0);
  useEffect(() => {
    opening.current += 1;
    setUndo([]);
    setFailed(false);
    if (text != null) setValue(text);
  }, [text]);

  function apply(next: string) {
    setFailed(false);
    if (next === value) return;
    setUndo((u) => [...u, { before: value, after: next }]);
    setValue(next);
  }
  function undoLast() {
    const last = undo[undo.length - 1];
    if (!last) return;
    setValue(last.before);
    setUndo(undo.slice(0, -1));
    // The button is about to be disabled, which would drop the focus.
    if (undo.length === 1) field.current?.focus();
  }
  async function toMarkdown() {
    const started = opening.current;
    const html = await loadHtml?.().catch(() => null);
    if (started !== opening.current) return;
    const markdown = html ? htmlToMarkdown(html) : "";
    if (markdown) apply(markdown);
    else setFailed(true);
  }

  const empty = !value.trim();
  async function run(kind: "copy" | "save") {
    setBusy(kind);
    try {
      await (kind === "copy" ? onCopy(value) : onSaveSnippet(value));
      onClose();
    } finally {
      setBusy(null);
    }
  }

  return (
    <Dialog open={text != null} onOpenChange={(o) => !o && onClose()}>
      <DialogContent title={tr("edit_title")} description={tr("edit_desc")}>
        <div
          className="dialogForm"
          onKeyDown={(e) => {
            if (!(e.metaKey || e.ctrlKey)) return;
            if (e.key === "Enter" && !empty) {
              e.preventDefault();
              onClose();
              onPaste(value);
            } else if (e.key.toLowerCase() === "z" && !e.shiftKey && undo[undo.length - 1]?.after === value) {
              // Typing after a change is undone by the field first.
              e.preventDefault();
              undoLast();
            }
          }}
        >
          <div className="transforms" role="group" aria-label={tr("transform")}>
            {TRANSFORMS.map(({ label, run: transform }) => (
              <Button key={label} variant="secondary" size="sm" disabled={empty} onClick={() => apply(transform(value))}>
                {tr(label)}
              </Button>
            ))}
            {loadHtml && (
              <Button variant="secondary" size="sm" onClick={() => void toMarkdown()}>
                Markdown
              </Button>
            )}
            <Button variant="ghost" size="sm" disabled={undo.length === 0} onClick={undoLast}>
              {tr("undo")}
            </Button>
          </div>
          <Alert open={failed} tone="danger" title={tr("tf_markdown_failed")} />
          <Textarea
            ref={field}
            label={tr("text_label")}
            autoFocus
            rows={8}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            data-testid="edit-text"
          />
          <div className="dialogActions">
            <Button variant="secondary" size="sm" loading={busy === "save"} disabled={empty} onClick={() => run("save")}>
              {tr("save_snippet")}
            </Button>
            <span className="spacer" />
            <Button variant="secondary" size="sm" loading={busy === "copy"} disabled={empty} onClick={() => run("copy")}>
              {tr("copy")}
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={empty}
              onClick={() => {
                onClose();
                onPaste(value);
              }}
              data-testid="edit-paste"
            >
              {tr("hint_paste")}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
