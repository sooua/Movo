import { invoke } from "@tauri-apps/api/core";
import { Minus, Moon, Pause, RefreshCw, Settings as SettingsIcon, Sun, X } from "lucide-react";
import Badge from "../components/arc/badge/badge";
import type { Tr } from "../i18n";
import type { Theme } from "../lib/theme";
import { IconButton } from "./IconButton";
import { MovoMark } from "./MovoMark";

export function TitleBar({
  tr,
  count,
  paused,
  deviceCount,
  theme,
  locked,
  inSettings,
  onHome,
  onToggleTheme,
  onToggleSettings,
  onClose,
}: {
  tr: Tr;
  /** Items shown ("200+" when there are more); null while the first load is still running. */
  count: string | null;
  paused: boolean;
  deviceCount: number;
  theme: Theme;
  locked: boolean;
  inSettings: boolean;
  onHome: () => void;
  onToggleTheme: () => void;
  onToggleSettings: () => void;
  onClose: () => void;
}) {
  // Leaving settings saves a field on blur; keep focus put so that save cannot
  // re-render between mousedown and click and swallow the click.
  const keepFocus = (e: { preventDefault: () => void }) => {
    if (inSettings) e.preventDefault();
  };
  const icon = { size: 16, strokeWidth: 1.75, "aria-hidden": true } as const;
  return (
    <header className="titlebar" data-tauri-drag-region>
      <button type="button" className="home" onMouseDown={keepFocus} onClick={onHome} aria-label={inSettings ? tr("back") : "Movo"}>
        <MovoMark size={20} />
        <span className="brand">Movo</span>
      </button>
      <span className="count" data-tauri-drag-region>
        {!locked && !inSettings && count != null && `${count} ${tr("items")}`}
      </span>
      {paused && (
        <Badge tone="warning" size="sm" pill icon={<Pause size={11} aria-hidden="true" />}>
          {tr("paused")}
        </Badge>
      )}
      {deviceCount > 0 && (
        <Badge tone="success" size="sm" pill icon={<RefreshCw size={11} aria-hidden="true" />} aria-label={`${deviceCount} ${tr("nav_devices")}`}>
          {deviceCount}
        </Badge>
      )}
      <div className="winControls">
        <IconButton label={tr(theme === "dark" ? "theme_light" : "theme_dark")} onClick={onToggleTheme}>
          {theme === "dark" ? <Moon {...icon} /> : <Sun {...icon} />}
        </IconButton>
        {!locked && (
          <IconButton label={tr("settings")} onMouseDown={keepFocus} onClick={onToggleSettings} aria-pressed={inSettings} data-testid="open-settings">
            <SettingsIcon {...icon} />
          </IconButton>
        )}
        <IconButton label={tr("minimize")} onClick={() => invoke("minimize_window")}>
          <Minus {...icon} />
        </IconButton>
        <IconButton label={tr("close")} className="closeBtn" onClick={onClose}>
          <X {...icon} />
        </IconButton>
      </div>
    </header>
  );
}
