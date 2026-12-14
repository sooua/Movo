import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { KeyRound, Laptop, Plus, X } from "lucide-react";
import { Button } from "../components/arc/button/button";
import { Dialog, DialogContent } from "../components/arc/dialog/dialog";
import { Input } from "../components/arc/input/input";
import { Textarea } from "../components/arc/textarea/textarea";
import { fill, type Tr } from "../i18n";
import type { DeviceRow, PairingInfo, SyncInfo } from "../lib/types";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { IconButton } from "../ui/IconButton";
import { Group } from "./rows";

export function DevicesSection({ tr, flash }: { tr: Tr; flash: (m: string) => void }) {
  const [info, setInfo] = useState<SyncInfo | null>(null);
  const [devices, setDevices] = useState<DeviceRow[]>([]);
  const [pairing, setPairing] = useState<PairingInfo | null>(null);
  const [pairOpen, setPairOpen] = useState(false);
  const [joinOpen, setJoinOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [revoking, setRevoking] = useState<DeviceRow | null>(null);
  const [revokeOpen, setRevokeOpen] = useState(false);

  function refresh() {
    invoke<SyncInfo>("sync_info").then(setInfo).catch(() => {});
    invoke<DeviceRow[]>("list_devices").then(setDevices).catch(() => {});
  }

  useEffect(() => {
    refresh();
    const uns = [
      listen<string>("device-paired", (e) => {
        flash(fill(tr("paired"), { name: e.payload }));
        setPairOpen(false);
        refresh();
      }),
      listen<string>("pairing-failed", () => {
        flash(tr("pairing_failed"));
        setPairOpen(false);
      }),
    ];
    return () => uns.forEach((u) => u.then((f) => f()));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function startPairing() {
    setBusy(true);
    try {
      setPairing(await invoke<PairingInfo>("pairing_start"));
      setPairOpen(true);
    } catch {
      flash(tr("pairing_start_failed"));
    } finally {
      setBusy(false);
    }
  }

  async function revoke() {
    if (!revoking) return;
    try {
      await invoke("remove_device", { recipient: revoking.recipient });
      refresh();
    } catch {
      flash(tr("revoke_failed"));
    }
  }

  return (
    <>
      <Group title={tr("devices")} description={info ? `${tr("this_device")}: ${info.name}` : undefined}>
        {devices.length === 0 ? (
          <p className="listEmpty">{tr("no_devices")}</p>
        ) : (
          <ul className="deviceList">
            {devices.map((d) => (
              <li key={d.recipient} className="deviceRow">
                <span className="deviceIcon">
                  <Laptop size={16} strokeWidth={1.75} aria-hidden="true" />
                </span>
                <span className="deviceName" title={d.recipient}>
                  {d.name}
                </span>
                <IconButton
                  label={`${tr("revoke")} ${d.name}`}
                  side="left"
                  onClick={() => {
                    setRevoking(d);
                    setRevokeOpen(true);
                  }}
                >
                  <X size={15} strokeWidth={1.75} aria-hidden="true" />
                </IconButton>
              </li>
            ))}
          </ul>
        )}
        <div className="groupActions">
          <Button variant="secondary" size="sm" onClick={() => setJoinOpen(true)} disabled={busy}>
            <KeyRound size={15} strokeWidth={1.75} aria-hidden="true" />
            {tr("enter_code")}
          </Button>
          <Button variant="primary" size="sm" onClick={startPairing} loading={busy} data-testid="add-device">
            <Plus size={15} strokeWidth={1.75} aria-hidden="true" />
            {tr("add_device")}
          </Button>
        </div>
      </Group>

      <Dialog open={pairOpen} onOpenChange={setPairOpen}>
        <DialogContent title={tr("add_device")} description={tr("add_device_desc")}>
          {pairing && (
            <div className="dialogForm">
              <div className="pairCode" aria-label={tr("code_label")}>
                {pairing.code.split("").map((ch, i) => (
                  <span key={i}>{ch}</span>
                ))}
              </div>
              <Textarea label={tr("token_label")} className="tokenField" readOnly autoFocus rows={3} value={pairing.token} onFocus={(e) => e.currentTarget.select()} />
              <p className="waiting">
                <span className="waitingDot" aria-hidden="true" />
                {tr("waiting_join")}
              </p>
            </div>
          )}
        </DialogContent>
      </Dialog>

      <JoinDialog tr={tr} open={joinOpen} onOpenChange={setJoinOpen} flash={flash} onJoined={refresh} />

      <ConfirmDialog
        open={revokeOpen}
        onOpenChange={setRevokeOpen}
        title={fill(tr("revoke_title"), { name: revoking?.name ?? "" })}
        description={tr("revoke_desc")}
        confirmLabel={tr("revoke")}
        cancelLabel={tr("cancel")}
        onConfirm={revoke}
      />
    </>
  );
}

function JoinDialog({
  tr,
  open,
  onOpenChange,
  flash,
  onJoined,
}: {
  tr: Tr;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  flash: (m: string) => void;
  onJoined: () => void;
}) {
  const [token, setToken] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (open) {
      setToken("");
      setCode("");
    }
  }, [open]);
  const ready = token.trim() !== "" && code.trim() !== "";

  async function join() {
    if (!ready) return;
    setBusy(true);
    try {
      await invoke("pairing_join", { token: token.trim(), code: code.trim() });
      flash(tr("joined"));
      onOpenChange(false);
      onJoined();
    } catch {
      flash(tr("join_failed"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent title={tr("enter_code")} description={tr("enter_code_desc")}>
        <form
          className="dialogForm"
          onSubmit={(e) => {
            e.preventDefault();
            join();
          }}
        >
          <Textarea label={tr("paste_token")} className="tokenField" rows={3} autoFocus value={token} onChange={(e) => setToken(e.target.value)} />
          <Input
            label={tr("six_digit")}
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={6}
            value={code}
            onChange={(e) => setCode(e.target.value)}
          />
          <div className="dialogActions">
            <Button type="button" variant="secondary" size="sm" onClick={() => onOpenChange(false)}>
              {tr("cancel")}
            </Button>
            <Button type="submit" variant="primary" size="sm" loading={busy} disabled={!ready}>
              {tr("join")}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
