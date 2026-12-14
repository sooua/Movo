import { useEffect, useState } from "react";
import { Button } from "../components/arc/button/button";
import { Dialog, DialogContent } from "../components/arc/dialog/dialog";
import { Input } from "../components/arc/input/input";
import { Textarea } from "../components/arc/textarea/textarea";
import type { Tr } from "../i18n";

export function SnippetDialog({
  tr,
  open,
  onOpenChange,
  onSave,
}: {
  tr: Tr;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSave: (text: string, label: string) => Promise<void>;
}) {
  const [text, setText] = useState("");
  const [label, setLabel] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (open) {
      setText("");
      setLabel("");
    }
  }, [open]);

  async function save() {
    const value = text.trim();
    if (!value) return;
    setBusy(true);
    try {
      await onSave(value, label.trim());
      onOpenChange(false);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent title={tr("new_snippet")} description={tr("snippet_desc")}>
        <div className="dialogForm">
          <Textarea
            label={tr("snippet_label")}
            autoFocus
            rows={5}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                save();
              }
            }}
          />
          <p className="fieldHint">{tr("vars_hint")}</p>
          <Input label={tr("group")} placeholder={tr("group_placeholder")} value={label} onChange={(e) => setLabel(e.target.value)} />
          <div className="dialogActions">
            <Button variant="secondary" size="sm" onClick={() => onOpenChange(false)}>
              {tr("cancel")}
            </Button>
            <Button variant="primary" size="sm" loading={busy} disabled={!text.trim()} onClick={save}>
              {tr("save")}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
