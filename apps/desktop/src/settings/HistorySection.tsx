import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Plus, X } from "lucide-react";
import { Button } from "../components/arc/button/button";
import { Input } from "../components/arc/input/input";
import { Select } from "../components/arc/select/select";
import { fill, type Tr } from "../i18n";
import { formatBytes } from "../lib/format";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { IconButton } from "../ui/IconButton";
import { Group, SettingRow, SwitchRow } from "./rows";
import type { Draft } from "./Settings";

type Clear = "before" | "history" | "all";

export function HistorySection({
  tr,
  draft,
  onDraft,
  onLimitsBlur,
  flash,
  refresh,
}: {
  tr: Tr;
  draft: Draft;
  onDraft: (p: Partial<Draft>) => void;
  onLimitsBlur: () => void;
  flash: (m: string) => void;
  refresh: () => void;
}) {
  const [dbSize, setDbSize] = useState<number | null>(null);
  const [clearDays, setClearDays] = useState("7");
  const [confirm, setConfirm] = useState<Clear>("history");
  const [confirmOpen, setConfirmOpen] = useState(false);
  const ask = (kind: Clear) => {
    setConfirm(kind);
    setConfirmOpen(true);
  };
  const [newApp, setNewApp] = useState("");

  const loadSize = () => invoke<number>("db_size").then(setDbSize).catch(() => {});
  useEffect(() => {
    loadSize();
  }, []);

  async function runClear(kind: Clear) {
    try {
      const n =
        kind === "before"
          ? await invoke<number>("clear_history_before", { days: Number(clearDays) })
          : await invoke<number>("clear_history", { keepFavorites: kind === "history" });
      flash(fill(tr("cleared"), { n }));
      refresh();
      loadSize();
    } catch {
      flash(tr("clear_failed"));
    }
  }

  async function exportHistory() {
    try {
      const path = await invoke<string>("export_history");
      flash(fill(tr("export_done"), { path }));
    } catch {
      flash(tr("export_failed"));
    }
  }

  function addApp() {
    const a = newApp.trim();
    if (a && !draft.apps.includes(a)) onDraft({ apps: [...draft.apps, a] });
    setNewApp("");
  }

  const confirmCopy: Record<Clear, { title: string; description: string }> = {
    before: { title: `${tr("clear_before")} ${clearDays} ${tr("days_unit")}`, description: fill(tr("clear_before_desc"), { n: clearDays }) },
    history: { title: tr("clear_history"), description: tr("clear_history_desc") },
    all: { title: tr("clear_all"), description: tr("clear_all_desc") },
  };

  return (
    <>
      <Group title={tr("retention_label")} description={tr("retention_desc")}>
        <SettingRow title={tr("max_items")}>
          <div className="rowField numField">
            <Input
              label={tr("max_items")}
              type="number"
              min="1"
              inputMode="numeric"
              placeholder="∞"
              value={draft.maxItems}
              onChange={(e) => onDraft({ maxItems: e.target.value })}
              onBlur={onLimitsBlur}
            />
            <span className="unit">{tr("items")}</span>
          </div>
        </SettingRow>
        <SettingRow title={tr("keep_days")}>
          <div className="rowField numField withUnit">
            <Input
              label={tr("keep_days")}
              type="number"
              min="1"
              inputMode="numeric"
              placeholder="∞"
              value={draft.retentionDays}
              onChange={(e) => onDraft({ retentionDays: e.target.value })}
              onBlur={onLimitsBlur}
            />
            <span className="unit">{tr("days_unit")}</span>
          </div>
        </SettingRow>
        <SettingRow title={tr("disk_usage")}>
          <span className="stat">{dbSize == null ? "—" : formatBytes(dbSize)}</span>
        </SettingRow>
      </Group>

      <Group title={tr("privacy")} description={tr("privacy_desc")}>
        <SettingRow title={tr("sensitive_ttl")} description={tr("sensitive_ttl_desc")}>
          <div className="rowSelect narrow" data-testid="sensitive-ttl">
            <Select
              label={tr("sensitive_ttl")}
              value={draft.sensitiveTtl}
              options={[
                { value: "off", label: tr("ttl_off") },
                ...["1", "5", "15"].map((m) => ({ value: m, label: `${m} ${tr("ttl_min")}` })),
                { value: "60", label: tr("ttl_hour") },
                { value: "1440", label: tr("ttl_day") },
              ]}
              onValueChange={(sensitiveTtl) => onDraft({ sensitiveTtl })}
            />
          </div>
        </SettingRow>
        <SwitchRow title={tr("ocr_setting")} description={tr("ocr_desc")} checked={draft.ocr} onChange={(ocr) => onDraft({ ocr })} />
      </Group>

      <Group title={tr("excluded_label")} description={tr("excluded_desc")}>
        <div className="chipAdd">
          <div className="rowField grow">
            <Input
              label={tr("app_label")}
              value={newApp}
              placeholder={tr("app_placeholder")}
              onChange={(e) => setNewApp(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") addApp();
              }}
            />
          </div>
          <Button variant="secondary" size="sm" onClick={addApp} disabled={!newApp.trim()}>
            <Plus size={15} strokeWidth={1.75} aria-hidden="true" />
            {tr("add")}
          </Button>
        </div>
        {draft.apps.length === 0 ? (
          <p className="listEmpty">{tr("none")}</p>
        ) : (
          <ul className="chipList">
            {draft.apps.map((a) => (
              <li key={a} className="appChip">
                {a}
                <IconButton label={`${tr("remove")} ${a}`} side="top" onClick={() => onDraft({ apps: draft.apps.filter((x) => x !== a) })}>
                  <X size={13} strokeWidth={1.75} aria-hidden="true" />
                </IconButton>
              </li>
            ))}
          </ul>
        )}
      </Group>

      <Group title={tr("danger_zone")}>
        <SettingRow title={tr("clear_before")}>
          <div className="rowSelect narrow">
            <Select
              label={tr("clear_before")}
              value={clearDays}
              options={["1", "7", "30"].map((d) => ({ value: d, label: `${d} ${tr("days_unit")}` }))}
              onValueChange={setClearDays}
            />
          </div>
          <Button variant="danger" size="sm" onClick={() => ask("before")}>
            {tr("do_clear")}
          </Button>
        </SettingRow>
        <SettingRow title={tr("clear_history")} description={tr("clear_history_hint")}>
          <Button variant="danger" size="sm" onClick={() => ask("history")}>
            {tr("do_clear")}
          </Button>
        </SettingRow>
        <SettingRow title={tr("clear_all")} description={tr("clear_all_hint")}>
          <Button variant="danger" size="sm" onClick={() => ask("all")}>
            {tr("do_clear")}
          </Button>
        </SettingRow>
        <SettingRow title={tr("export")} description={tr("export_desc")}>
          <Button variant="secondary" size="sm" onClick={exportHistory}>
            {tr("do_export")}
          </Button>
        </SettingRow>
      </Group>

      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title={confirmCopy[confirm].title}
        description={confirmCopy[confirm].description}
        confirmLabel={tr("do_clear")}
        cancelLabel={tr("cancel")}
        onConfirm={() => runClear(confirm)}
      />
    </>
  );
}
