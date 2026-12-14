import { useEffect, useId, useState } from "react";
import { Button } from "../components/arc/button/button";
import { Dialog, DialogContent } from "../components/arc/dialog/dialog";
import { Input } from "../components/arc/input/input";
import type { Tr } from "../i18n";

/** Name the group an item belongs to; existing groups are offered as you type. */
export function LabelDialog({
  tr,
  label,
  groups,
  onClose,
  onSave,
}: {
  tr: Tr;
  /** Current label; null keeps the dialog closed. */
  label: string | null;
  groups: string[];
  onClose: () => void;
  onSave: (label: string) => Promise<void>;
}) {
  const listId = useId();
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (label != null) setValue(label);
  }, [label]);

  async function save() {
    setBusy(true);
    try {
      await onSave(value.trim());
      onClose();
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={label != null} onOpenChange={(o) => !o && onClose()}>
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
            value={value}
            onChange={(e) => setValue(e.target.value)}
            data-testid="group-input"
          />
          <datalist id={listId}>
            {groups.map((g) => (
              <option key={g} value={g} />
            ))}
          </datalist>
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
