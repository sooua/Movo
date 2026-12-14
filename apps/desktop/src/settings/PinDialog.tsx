import { useEffect, useState } from "react";
import { Button } from "../components/arc/button/button";
import { Dialog, DialogContent } from "../components/arc/dialog/dialog";
import { Input } from "../components/arc/input/input";
import type { Tr } from "../i18n";

export function PinDialog({
  tr,
  open,
  onOpenChange,
  change,
  onSave,
}: {
  tr: Tr;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  change: boolean;
  onSave: (pin: string) => Promise<void>;
}) {
  const [pin, setPin] = useState("");
  const [busy, setBusy] = useState(false);
  const [invalid, setInvalid] = useState(false);
  useEffect(() => {
    if (open) {
      setPin("");
      setInvalid(false);
    }
  }, [open]);

  async function save() {
    // Same rule as the backend: 4 or more digits.
    if (!/^\d{4,}$/.test(pin.trim())) return setInvalid(true);
    setBusy(true);
    try {
      await onSave(pin.trim());
      onOpenChange(false);
    } catch {
      // The caller said what failed; keep the dialog open to fix it.
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent title={tr(change ? "pin_change" : "pin_set")} description={tr("app_lock_desc")}>
        <form
          className="dialogForm"
          onSubmit={(e) => {
            e.preventDefault();
            save();
          }}
        >
          <Input
            label={tr("pin_new")}
            type="password"
            inputMode="numeric"
            autoComplete="new-password"
            autoFocus
            placeholder={tr("pin_placeholder")}
            value={pin}
            error={invalid ? tr("pin_invalid") : undefined}
            onChange={(e) => {
              setPin(e.target.value);
              setInvalid(false);
            }}
          />
          <div className="dialogActions">
            <Button type="button" variant="secondary" size="sm" onClick={() => onOpenChange(false)}>
              {tr("cancel")}
            </Button>
            <Button type="submit" variant="primary" size="sm" loading={busy} disabled={!pin.trim()}>
              {tr("save")}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
