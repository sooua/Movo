import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { Alert } from "../components/arc/alert/alert";
import Badge from "../components/arc/badge/badge";
import { Button } from "../components/arc/button/button";
import { Select } from "../components/arc/select/select";
import { fill, type Key, type Tr } from "../i18n";
import { relTime } from "../lib/format";
import { PasswordDialog } from "./PasswordDialog";
import type { Draft } from "./Settings";
import { Group, SettingRow } from "./rows";

interface BackupStatus {
  password_set: boolean;
  last_ms: number | null;
  last_error: string | null;
}

/** Backend error codes that have their own message. */
const KNOWN: Record<string, Key> = {
  backup_no_dir: "backup_no_dir",
  backup_no_password: "backup_no_password",
  backup_wrong_password: "backup_wrong_password",
};

export function BackupSection({
  tr,
  draft,
  onDraft,
  flash,
  refresh,
}: {
  tr: Tr;
  draft: Draft;
  onDraft: (p: Partial<Draft>) => void;
  flash: (m: string) => void;
  refresh: () => void;
}) {
  const [status, setStatus] = useState<BackupStatus>({ password_set: false, last_ms: null, last_error: null });
  const [busy, setBusy] = useState<"backup" | "restore" | null>(null);
  const [setPwOpen, setSetPwOpen] = useState(false);
  // A backup file waiting for its password (one made elsewhere or before a change).
  const [restorePath, setRestorePath] = useState<string | null>(null);

  const load = () =>
    invoke<BackupStatus>("backup_status")
      .then(setStatus)
      .catch(() => {});
  useEffect(() => {
    load();
  }, []);

  const message = (code: string, fallback: Key) => (KNOWN[code] ? tr(KNOWN[code]) : fill(tr(fallback), { detail: code }));

  async function chooseFolder() {
    const dir = await open({ directory: true, defaultPath: draft.backupDir ?? undefined }).catch(() => null);
    if (typeof dir === "string") onDraft({ backupDir: dir });
  }

  async function backupNow() {
    setBusy("backup");
    try {
      await invoke<string>("backup_now");
      flash(tr("backup_done"));
    } catch (e) {
      flash(message(String(e), "backup_failed"));
    } finally {
      setBusy(null);
      load();
    }
  }

  async function restore(path: string, password: string | null) {
    const n = await invoke<number>("restore_backup", { path, password });
    flash(n > 0 ? fill(tr("restore_done"), { n }) : tr("restore_nothing"));
    refresh();
  }

  async function chooseRestore() {
    const path = await open({
      multiple: false,
      directory: false,
      defaultPath: draft.backupDir ?? undefined,
      filters: [{ name: tr("backup_file"), extensions: ["movobak"] }],
    }).catch(() => null);
    if (typeof path !== "string") return;
    setBusy("restore");
    try {
      await restore(path, null);
    } catch (e) {
      const code = String(e);
      // Not the saved password (or none saved): ask for this backup's.
      if (code === "backup_wrong_password" || code === "backup_no_password") setRestorePath(path);
      else flash(message(code, "backup_restore_failed"));
    } finally {
      setBusy(null);
    }
  }

  return (
    <>
      <Group description={tr("backup_desc")}>
        <SettingRow title={tr("backup_folder")} description={draft.backupDir ?? tr("backup_folder_desc")}>
          <Button variant="secondary" size="sm" onClick={chooseFolder} data-testid="backup-folder">
            {tr("choose_folder")}
          </Button>
        </SettingRow>
        <SettingRow
          title={
            <span className="titleWithBadge">
              {tr("backup_password")}
              <Badge size="sm" tone={status.password_set ? "success" : undefined}>
                {tr(status.password_set ? "password_set" : "not_set")}
              </Badge>
            </span>
          }
          description={tr("backup_password_desc")}
        >
          <Button variant="secondary" size="sm" onClick={() => setSetPwOpen(true)} data-testid="backup-password">
            {tr(status.password_set ? "change_password" : "set_password")}
          </Button>
        </SettingRow>
        <SettingRow title={tr("backup_interval")}>
          <div className="rowSelect narrow" data-testid="backup-interval">
            <Select
              label={tr("backup_interval")}
              value={draft.backupInterval}
              options={[
                { value: "off", label: tr("backup_off") },
                { value: "24", label: tr("backup_daily") },
                { value: "168", label: tr("backup_weekly") },
              ]}
              onValueChange={(backupInterval) => onDraft({ backupInterval })}
            />
          </div>
        </SettingRow>
        <SettingRow
          title={tr("backup_now")}
          description={status.last_ms ? fill(tr("backup_last"), { time: relTime(status.last_ms, tr) }) : tr("backup_never")}
        >
          <Button variant="secondary" size="sm" loading={busy === "backup"} onClick={backupNow} data-testid="backup-now">
            {tr("backup_now")}
          </Button>
        </SettingRow>
        <Alert
          open={!!status.last_error}
          tone="danger"
          title={status.last_error ? message(status.last_error, "backup_failed") : ""}
        />
        <SettingRow title={tr("restore_backup")} description={tr("restore_backup_desc")}>
          <Button variant="secondary" size="sm" loading={busy === "restore"} onClick={chooseRestore} data-testid="restore-backup">
            {tr("do_restore")}
          </Button>
        </SettingRow>
      </Group>

      <PasswordDialog
        tr={tr}
        open={setPwOpen}
        onOpenChange={setSetPwOpen}
        title={tr("backup_password")}
        description={tr("backup_password_desc")}
        minLength={8}
        onSubmit={async (password) => {
          try {
            await invoke("set_backup_password", { password });
          } catch {
            throw tr("save_failed");
          }
          load();
        }}
      />
      <PasswordDialog
        tr={tr}
        open={restorePath != null}
        onOpenChange={(o) => !o && setRestorePath(null)}
        title={tr("restore_password_title")}
        submitLabel={tr("restore")}
        onSubmit={async (password) => {
          if (!restorePath) return;
          try {
            await restore(restorePath, password);
          } catch (e) {
            throw message(String(e), "backup_restore_failed");
          }
        }}
      />
    </>
  );
}
