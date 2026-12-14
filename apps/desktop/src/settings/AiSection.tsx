import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import Badge from "../components/arc/badge/badge";
import { Button } from "../components/arc/button/button";
import { Input } from "../components/arc/input/input";
import { PasswordField } from "../components/arc/password-field/password-field";
import type { Tr } from "../i18n";
import type { Draft } from "./Settings";
import { Group, SettingRow } from "./rows";

/** Same rule as the backend: https, or plain http to this computer only. */
function secureUrl(url: string): boolean {
  const u = url.trim().toLowerCase();
  if (!u || u.startsWith("https://")) return true;
  return ["http://localhost", "http://127.0.0.1", "http://[::1]"].some(
    (p) => u === p || u.startsWith(`${p}:`) || u.startsWith(`${p}/`),
  );
}

export function AiSection({
  tr,
  draft,
  onDraft,
  onBlur,
  flash,
}: {
  tr: Tr;
  draft: Draft;
  onDraft: (p: Partial<Draft>) => void;
  onBlur: () => void;
  flash: (m: string) => void;
}) {
  const [keySet, setKeySet] = useState(false);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    invoke<boolean>("ai_key_set").then(setKeySet).catch(() => {});
  }, []);

  async function saveKey(value: string) {
    setBusy(true);
    try {
      await invoke("set_ai_key", { key: value });
      setKeySet(!!value.trim());
      setKey("");
    } catch {
      flash(tr("save_failed"));
    } finally {
      setBusy(false);
    }
  }

  const urlOk = secureUrl(draft.aiBaseUrl);

  return (
    <Group description={tr("ai_desc")}>
      <SettingRow stack title={tr("ai_base_url")} description={tr("ai_base_url_desc")}>
        <div className="rowField grow">
          <Input
            label={tr("ai_base_url")}
            type="url"
            spellCheck={false}
            placeholder="https://api.openai.com/v1"
            value={draft.aiBaseUrl}
            error={urlOk ? undefined : tr("ai_insecure_url")}
            onChange={(e) => onDraft({ aiBaseUrl: e.target.value })}
            onBlur={onBlur}
            data-testid="ai-base-url"
          />
        </div>
      </SettingRow>
      <SettingRow stack title={tr("ai_model")}>
        <div className="rowField grow">
          <Input
            label={tr("ai_model")}
            spellCheck={false}
            placeholder="gpt-4o-mini"
            value={draft.aiModel}
            onChange={(e) => onDraft({ aiModel: e.target.value })}
            onBlur={onBlur}
            data-testid="ai-model"
          />
        </div>
      </SettingRow>
      <SettingRow
        stack
        title={
          <span className="titleWithBadge">
            {tr("ai_key")}
            {keySet && (
              <Badge size="sm" tone="success">
                {tr("ai_key_saved")}
              </Badge>
            )}
          </span>
        }
        description={tr("ai_key_desc")}
      >
        <form
          className="chipAdd"
          onSubmit={(e) => {
            e.preventDefault();
            if (key.trim()) saveKey(key);
          }}
        >
          <div className="rowField grow">
            <PasswordField
              label={tr("ai_key")}
              autoComplete="off"
              spellCheck={false}
              value={key}
              placeholder={keySet ? "••••••••" : "sk-…"}
              messages={{ showPassword: tr("show_password"), hidePassword: tr("hide_password") }}
              onChange={(e) => setKey(e.target.value)}
              data-testid="ai-key"
            />
          </div>
          <Button type="submit" variant="secondary" size="sm" loading={busy} disabled={!key.trim()}>
            {tr("save")}
          </Button>
          {keySet && (
            <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => saveKey("")}>
              {tr("remove")}
            </Button>
          )}
        </form>
      </SettingRow>
    </Group>
  );
}
