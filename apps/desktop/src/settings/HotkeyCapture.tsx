import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import Badge from "../components/arc/badge/badge";
import { Button } from "../components/arc/button/button";
import { Kbd } from "../components/arc/kbd/kbd";
import type { Tr } from "../i18n";
import { accelFromEvent, accelKeys, prettyAccel } from "../lib/format";

/** Shows the hotkey as key caps; Record listens for the next combination, Esc cancels. */
export function HotkeyCapture({
  tr,
  os,
  hotkey,
  onHotkey,
  flash,
}: {
  tr: Tr;
  os: string;
  hotkey: string;
  onHotkey: (accel: string) => void;
  flash: (m: string) => void;
}) {
  const [active, setActive] = useState<string | null>(null);
  const [recording, setRecording] = useState(false);
  const platform = os === "macos" ? "mac" : "pc";

  useEffect(() => {
    invoke<string | null>("active_hotkey").then(setActive).catch(() => {});
  }, []);

  async function apply(accel: string) {
    try {
      const now = await invoke<string>("set_hotkey", { accel });
      onHotkey(accel);
      setActive(now);
      flash(`${tr("hotkey_label")}: ${prettyAccel(now, os)}`);
    } catch (e) {
      flash(`${tr("hotkey_label")}: ${e}`);
    }
    setRecording(false);
  }

  const shown = hotkey || active;

  return (
    <div className="keyCapture">
      {recording ? (
        <button
          type="button"
          className="keyListen"
          autoFocus
          onBlur={() => setRecording(false)}
          onKeyDown={(e) => {
            e.preventDefault();
            if (e.key === "Escape") return setRecording(false);
            const accel = accelFromEvent(e);
            if (accel) apply(accel);
          }}
        >
          {tr("hotkey_press")}
        </button>
      ) : (
        <span className="keys">
          {shown && <Kbd keys={accelKeys(shown)} platform={platform} />}
          {!hotkey && <Badge size="sm">{tr("hotkey_auto")}</Badge>}
        </span>
      )}
      {hotkey && !recording && (
        <Button variant="ghost" size="sm" onClick={() => apply("")}>
          {tr("hotkey_auto")}
        </Button>
      )}
      <Button variant="secondary" size="sm" onClick={() => setRecording(true)} disabled={recording} data-testid="hotkey-record">
        {tr("hotkey_record")}
      </Button>
    </div>
  );
}
