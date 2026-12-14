import { useEffect, useId, useState } from "react";
import { Button } from "../components/arc/button/button";
import { Dialog, DialogContent } from "../components/arc/dialog/dialog";
import { Input } from "../components/arc/input/input";
import type { Key, Tr } from "../i18n";

export interface ItemMeta {
  label: string;
  abbrev: string;
}

/** Errors the backend reports for an abbreviation, as message keys. */
const ABBREV_ERRORS: Record<string, Key> = { abbrev_taken: "abbrev_taken", abbrev_invalid: "abbrev_invalid" };

/**
 * Name an item's group (existing groups are offered as you type) and its
 * text-expander abbreviation.
 */
export function LabelDialog({
  tr,
  meta,
  groups,
  onClose,
  onSave,
}: {
  tr: Tr;
  /** Current values; null keeps the dialog closed. */
  meta: ItemMeta | null;
  groups: string[];
  onClose: () => void;
  /** Rejects with "abbrev_taken" / "abbrev_invalid" when the abbreviation can't be used. */
  onSave: (meta: ItemMeta) => Promise<void>;
}) {
  const listId = useId();
  const [label, setLabel] = useState("");
  const [abbrev, setAbbrev] = useState("");
  const [abbrevError, setAbbrevError] = useState<Key | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (meta) {
      setLabel(meta.label);
      setAbbrev(meta.abbrev);
      setAbbrevError(null);
    }
  }, [meta]);

  async function save() {
    setBusy(true);
    try {
      await onSave({ label: label.trim(), abbrev: abbrev.trim() });
      onClose();
    } catch (e) {
      // Keep the dialog open on an abbreviation problem so it can be fixed.
      const key = ABBREV_ERRORS[String(e)];
      if (key) setAbbrevError(key);
      else onClose();
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={meta != null} onOpenChange={(o) => !o && onClose()}>
      <DialogContent title={tr("group_title")} description={tr("group_desc")}>
        <form
          className="dialogForm"
          onSubmit={(e) => {
            e.preventDefault();
            save();
          }}
        >
          <Input
            label={tr("group")}
            autoFocus
            list={listId}
            placeholder={tr("group_placeholder")}
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            data-testid="group-input"
          />
          <datalist id={listId}>
            {groups.map((g) => (
              <option key={g} value={g} />
            ))}
          </datalist>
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
            data-testid="abbrev-input"
          />
          <div className="dialogActions">
            <Button type="button" variant="secondary" size="sm" onClick={onClose}>
              {tr("cancel")}
            </Button>
            <Button type="submit" variant="primary" size="sm" loading={busy}>
              {tr("save")}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
