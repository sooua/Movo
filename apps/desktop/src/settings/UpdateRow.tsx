import { useEffect, useRef, useState } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { relaunch } from "@tauri-apps/plugin-process";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { Button } from "../components/arc/button/button";
import type { Tr } from "../i18n";
import { SettingRow } from "./rows";

// Auto-update row: check GitHub Releases for a newer build and install it.
// Endpoint + signing pubkey are configured in tauri.conf.json.
export function UpdateRow({ tr, flash }: { tr: Tr; flash: (m: string) => void }) {
  const [status, setStatus] = useState<"idle" | "checking" | "available" | "none" | "installing">("idle");
  const [ver, setVer] = useState("");
  const updateRef = useRef<Update | null>(null);

  useEffect(() => {
    getVersion().then(setVer).catch(() => {});
  }, []);

  async function doCheck() {
    setStatus("checking");
    try {
      const upd = await check();
      updateRef.current = upd;
      setStatus(upd ? "available" : "none");
    } catch (e) {
      setStatus("idle");
      flash(`${tr("update_error")}: ${e}`);
    }
  }

  async function doInstall() {
    const upd = updateRef.current;
    if (!upd) return;
    setStatus("installing");
    try {
      await upd.downloadAndInstall();
      await relaunch();
    } catch (e) {
      setStatus("available");
      flash(`${tr("update_error")}: ${e}`);
    }
  }

  const desc =
    status === "available"
      ? `${tr("update_available")} ${updateRef.current?.version ?? ""}`
      : status === "none"
        ? `${tr("update_uptodate")}${ver ? ` · v${ver}` : ""}`
        : ver
          ? `v${ver}`
          : undefined;

  return (
    <SettingRow title={tr("updates")} description={desc}>
      {status === "available" || status === "installing" ? (
        <Button variant="primary" size="sm" loading={status === "installing"} onClick={doInstall}>
          {tr("update_install")}
        </Button>
      ) : (
        <Button variant="secondary" size="sm" loading={status === "checking"} onClick={doCheck}>
          {tr("update_check")}
        </Button>
      )}
    </SettingRow>
  );
}
