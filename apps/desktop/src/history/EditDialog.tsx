import { useEffect, useState } from "react";
import { Button } from "../components/arc/button/button";
import { Dialog, DialogContent } from "../components/arc/dialog/dialog";
import { Textarea } from "../components/arc/textarea/textarea";
import type { Tr } from "../i18n";

/** Edit an item's text for one paste; the stored item is left as it was. */
export function EditDialog({
  tr,
  text,
  onClose,
  onPaste,
  onCopy,
  onSaveSnippet,
}: {
  tr: Tr;
  /** Text to edit; null keeps the dialog closed. */
  text: string | null;
  onClose: () => void;
  onPaste: (text: string) => void;
  onCopy: (text: string) => Promise<void>;
  onSaveSnippet: (text: string) => Promise<void>;
}) {
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState<"copy" | "save" | null>(null);
  useEffect(() => {
    if (text != null) setValue(text);
  }, [text]);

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
        <div className="dialogForm">
          <Textarea
            label={tr("text_label")}
            autoFocus
            rows={8}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !empty) {
                e.preventDefault();
                onClose();
                onPaste(value);
              }
            }}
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
