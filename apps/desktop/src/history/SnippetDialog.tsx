import { useEffect, useState } from "react";
import { Button } from "../components/arc/button/button";
import { Dialog, DialogContent } from "../components/arc/dialog/dialog";
import { Input } from "../components/arc/input/input";
import { Textarea } from "../components/arc/textarea/textarea";
import type { Key, Tr } from "../i18n";

export function SnippetDialog({
  tr,
  open,
  onOpenChange,
  onSave,
}: {
  tr: Tr;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Rejects with "abbrev_taken" / "abbrev_invalid" when the abbreviation can't be used. */
  onSave: (text: string, label: string, abbrev: string) => Promise<void>;
}) {
  const [text, setText] = useState("");
  const [label, setLabel] = useState("");
  const [abbrev, setAbbrev] = useState("");
  const [abbrevError, setAbbrevError] = useState<Key | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (open) {
      setText("");
      setLabel("");
      setAbbrev("");
      setAbbrevError(null);
    }
  }, [open]);

  async function save() {
    const value = text.trim();
    if (!value) return;
    setBusy(true);
    try {
      await onSave(value, label.trim(), abbrev.trim());
      onOpenChange(false);
    } catch (e) {
      const code = String(e);
      if (code === "abbrev_taken" || code === "abbrev_invalid") setAbbrevError(code);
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
          <Input
            label={tr("abbrev")}
            placeholder={tr("abbrev_placeholder")}
            value={abbrev}
            maxLength={32}
            spellCheck={false}
            error={abbrevError ? tr(abbrevError) : undefined}
            onChange={(e) => {
              setAbbrev(e.target.value);
              setAbbrevError(null);
            }}
          />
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
