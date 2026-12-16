import type { ReactNode } from "react";
import { Dialog, DialogContent } from "../components/arc/dialog/dialog";
import { Kbd } from "../components/arc/kbd/kbd";
import type { Key, Tr } from "../i18n";

/** Every history shortcut in one place, opened with "?" or from the footer. */
export function ShortcutsDialog({
  tr,
  open,
  onOpenChange,
  platform,
}: {
  tr: Tr;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  platform: "mac" | "pc";
}) {
  const k = (keys: string | string[]) => <Kbd keys={keys} size="sm" platform={platform} />;
  const rows: [ReactNode, Key][] = [
    [k(["up", "down"]), "hint_move"],
    [k("enter"), "hint_paste"],
    [k(["shift", "enter"]), "hint_plain"],
    [
      <>
        {k("mod")}
        <Kbd size="sm">1–9</Kbd>
      </>,
      "hint_quick",
    ],
    [k(["mod", "C"]), "copy"],
    [k(["mod", "E"]), "edit"],
    [k(["mod", "backspace"]), "delete"],
    [k(["shift", "up", "down"]), "sc_select_range"],
    [
      <>
        {k("mod")}
        <span className="scClick">{tr("sc_click")}</span>
      </>,
      "sc_select_toggle",
    ],
    [k("esc"), "sc_esc"],
    [<Kbd size="sm">?</Kbd>, "sc_help"],
  ];
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent title={tr("shortcuts")}>
        <dl className="shortcutList" data-testid="shortcuts">
          {rows.map(([keys, label]) => (
            <div key={label}>
              <dt>{keys}</dt>
              <dd>{tr(label)}</dd>
            </div>
          ))}
        </dl>
      </DialogContent>
    </Dialog>
  );
}
