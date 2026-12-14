import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Button } from "../components/arc/button/button";
import { Select } from "../components/arc/select/select";
import type { Lang, Tr } from "../i18n";
import { HotkeyCapture } from "./HotkeyCapture";
import { PinDialog } from "./PinDialog";
import { Group, SettingRow, SwitchRow } from "./rows";
import { UpdateRow } from "./UpdateRow";

const LANGUAGES: { value: Lang; label: string }[] = [
  { value: "en", label: "English" },
  { value: "zh", label: "简体中文" },
];

export function GeneralSection({
  tr,
  lang,
  os,
  onLang,
  hotkey,
  onHotkey,
  expander,
  onExpander,
  flash,
}: {
  tr: Tr;
  lang: Lang;
  os: string;
  onLang: (l: Lang) => void;
  hotkey: string;
  onHotkey: (accel: string) => void;
  expander: boolean;
  onExpander: (on: boolean) => void;
  flash: (m: string) => void;
}) {
  const [autostart, setAutostart] = useState(false);
  const [paused, setPaused] = useState(false);
  const [pinSet, setPinSet] = useState(false);
  const [pinOpen, setPinOpen] = useState(false);

  useEffect(() => {
    invoke<boolean>("get_autostart").then(setAutostart).catch(() => {});
    invoke<boolean>("get_paused").then(setPaused).catch(() => {});
    invoke<boolean>("pin_is_set").then(setPinSet).catch(() => {});
  }, []);

  async function changeAutostart(next: boolean) {
    setAutostart(next);
    try {
      await invoke("set_autostart", { enabled: next });
    } catch {
      setAutostart(!next);
      flash(tr("autostart_failed"));
    }
  }

  function changePaused(next: boolean) {
    setPaused(next);
    invoke("set_paused", { paused: next }).catch(() => setPaused(!next));
  }

  async function savePin(pin: string) {
    try {
      await invoke("set_pin", { pin });
    } catch (e) {
      flash(tr("pin_invalid"));
      throw e;
    }
    setPinSet(pin.length > 0);
    flash(tr(pin ? "pin_saved" : "pin_cleared"));
  }

  return (
    <>
      <Group>
        <SettingRow title={tr("language")}>
          <div className="rowSelect">
            <Select label={tr("language")} value={lang} options={LANGUAGES} onValueChange={(v) => onLang(v as Lang)} />
          </div>
        </SettingRow>
        <SettingRow title={tr("hotkey_label")} description={tr("hotkey_desc")}>
          <HotkeyCapture tr={tr} os={os} hotkey={hotkey} onHotkey={onHotkey} flash={flash} />
        </SettingRow>
        <SwitchRow title={tr("launch_login")} checked={autostart} onChange={changeAutostart} />
        <SwitchRow title={tr("pause_capture")} description={tr("pause_capture_desc")} checked={paused} onChange={changePaused} />
        {/* The keyboard hook it needs exists only on Windows so far. */}
        {os === "windows" && (
          <SwitchRow title={tr("expander")} description={tr("expander_desc")} checked={expander} onChange={onExpander} />
        )}
        <SettingRow title={tr("app_lock")} description={tr("app_lock_desc")}>
          {pinSet && (
            <Button variant="ghost" size="sm" onClick={() => savePin("")}>
              {tr("pin_remove")}
            </Button>
          )}
          <Button variant="secondary" size="sm" onClick={() => setPinOpen(true)}>
            {tr(pinSet ? "pin_change" : "pin_set")}
          </Button>
        </SettingRow>
        <UpdateRow tr={tr} flash={flash} />
      </Group>
      <PinDialog tr={tr} open={pinOpen} onOpenChange={setPinOpen} change={pinSet} onSave={savePin} />
    </>
  );
}
