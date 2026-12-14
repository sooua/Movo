import { useEffect, useState } from "react";
import { Button } from "../components/arc/button/button";
import { Dialog, DialogContent } from "../components/arc/dialog/dialog";
import { PasswordField } from "../components/arc/password-field/password-field";
import type { Tr } from "../i18n";

/**
 * Ask for a password. `onSubmit` rejects with a message to show under the
 * field (wrong password, too short); the dialog stays open so it can be fixed.
 */
export function PasswordDialog({
  tr,
  open,
  title,
  description,
  minLength = 0,
  submitLabel,
  onOpenChange,
  onSubmit,
}: {
  tr: Tr;
  open: boolean;
  title: string;
  description?: string;
  minLength?: number;
  /** Defaults to Save. */
  submitLabel?: string;
  onOpenChange: (open: boolean) => void;
  onSubmit: (password: string) => Promise<void>;
}) {
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (open) {
      setValue("");
      setError(null);
    }
  }, [open]);

  async function submit() {
    if ([...value].length < minLength) return setError(tr("password_short"));
    setBusy(true);
    try {
      await onSubmit(value);
      onOpenChange(false);
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(o) => !busy && onOpenChange(o)}>
      <DialogContent title={title} description={description}>
        <form
          className="dialogForm"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <PasswordField
            label={tr("backup_password")}
            autoFocus
            autoComplete="new-password"
            value={value}
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? "password-dialog-error" : undefined}
            messages={{ showPassword: tr("show_password"), hidePassword: tr("hide_password") }}
            onChange={(e) => {
              setValue(e.target.value);
              setError(null);
            }}
            data-testid="password-input"
          />
          {error && (
            <p id="password-dialog-error" className="fieldError" role="alert">
              {error}
            </p>
          )}
          <div className="dialogActions">
            <Button type="button" variant="secondary" size="sm" disabled={busy} onClick={() => onOpenChange(false)}>
              {tr("cancel")}
            </Button>
            <Button type="submit" variant="primary" size="sm" loading={busy} disabled={!value}>
              {submitLabel ?? tr("save")}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
