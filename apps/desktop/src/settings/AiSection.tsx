import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { RefreshCw, SlidersHorizontal } from "lucide-react";
import Badge from "../components/arc/badge/badge";
import { Button } from "../components/arc/button/button";
import { Combobox } from "../components/arc/combobox/combobox";
import { Input } from "../components/arc/input/input";
import { PasswordField } from "../components/arc/password-field/password-field";
import { fill, type Lang, type Tr } from "../i18n";
import { IconButton } from "../ui/IconButton";
import { isLocalUrl, PROVIDERS, providerFor } from "./providers";
import type { Draft } from "./Settings";
import { Group, SettingRow } from "./rows";

/** Same rule as the backend: https, or plain http to this computer only. */
function secureUrl(url: string): boolean {
  const u = url.trim().toLowerCase();
  if (!u || u.startsWith("https://")) return true;
  return isLocalUrl(u);
}

/** The model list of the address in `url`. */
type Models = { url: string } & ModelList;
type ModelList = { state: "idle" } | { state: "loading" } | { state: "ready"; ids: string[] } | { state: "error"; detail: string };

export function AiSection({
  tr,
  lang,
  draft,
  onDraft,
  onCommit,
  onBlur,
  flash,
}: {
  tr: Tr;
  lang: Lang;
  draft: Draft;
  onDraft: (p: Partial<Draft>) => void;
  /** Set and save at once (a picked provider or model). */
  onCommit: (p: { aiBaseUrl?: string; aiModel?: string }) => Promise<boolean>;
  onBlur: () => void;
  flash: (m: string) => void;
}) {
  // The address a key is saved for; keys are kept per provider.
  const [keyUrl, setKeyUrl] = useState<string | null>(null);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  // The address the model list belongs to: updated on load, on a provider
  // pick and when the address field loses focus, not on every keystroke.
  const [listUrl, setListUrl] = useState<string | null>(null);
  // Bumped to load again for the same address (reload, or a changed key).
  const [reload, setReload] = useState(0);
  const [loaded, setLoaded] = useState<Models>({ url: "", state: "idle" });
  const [custom, setCustom] = useState(false);
  // The model field has focus: keep it when a list arrives mid-typing.
  const [typing, setTyping] = useState(false);

  // First load of the saved address.
  if (listUrl === null && draft.aiBaseUrl) setListUrl(draft.aiBaseUrl);

  useEffect(() => {
    const url = listUrl?.trim() ?? "";
    if (!url || !secureUrl(url)) return;
    // A slow answer for an earlier address or key must not replace a newer one.
    let alive = true;
    void (async () => {
      const hasKey = await invoke<boolean>("ai_key_set", { baseUrl: url }).catch(() => false);
      if (!alive) return;
      setKeyUrl(hasKey ? url : null);
      if (!hasKey && !isLocalUrl(url)) return setLoaded({ url, state: "idle" });
      setLoaded({ url, state: "loading" });
      try {
        const ids = await invoke<string[]>("ai_models", { baseUrl: url });
        if (alive) setLoaded({ url, state: "ready", ids });
      } catch (e) {
        if (alive) setLoaded({ url, state: "error", detail: String(e) });
      }
    })();
    return () => {
      alive = false;
    };
  }, [listUrl, reload]);

  // Only what belongs to the address on screen is shown.
  const address = draft.aiBaseUrl.trim();
  const keySet = !!address && keyUrl === address;
  const models: ModelList = loaded.url === address ? loaded : { state: "idle" };

  async function saveKey(value: string) {
    setBusy(true);
    try {
      await invoke("set_ai_key", { baseUrl: address, key: value });
      setKey("");
      setListUrl(address);
      setReload((n) => n + 1);
    } catch {
      flash(tr("save_failed"));
    } finally {
      setBusy(false);
    }
  }

  const urlOk = secureUrl(draft.aiBaseUrl);
  const current = providerFor(draft.aiBaseUrl);
  const customActive = custom || (!current && !!draft.aiBaseUrl.trim());

  async function pick(url: string) {
    setCustom(false);
    if (providerFor(draft.aiBaseUrl)?.url === url) return;
    // A key typed for the last provider must not be saved for this one.
    setKey("");
    if (await onCommit({ aiBaseUrl: url, aiModel: "" })) setListUrl(url);
  }

  const ids = models.state === "ready" ? models.ids : [];
  const options = (draft.aiModel && !ids.includes(draft.aiModel) ? [draft.aiModel, ...ids] : ids).map((id) => ({
    value: id,
    label: id,
  }));

  return (
    <Group description={tr("ai_desc")}>
      <SettingRow stack title={tr("ai_provider")}>
        <div className="providerGrid" role="group" aria-label={tr("ai_provider")}>
          {PROVIDERS.map((p) => (
            <button
              key={p.id}
              type="button"
              className="providerTile"
              aria-pressed={!customActive && current?.id === p.id}
              onClick={() => void pick(p.url)}
              data-testid={`ai-provider-${p.id}`}
            >
              <span className="providerLogo" aria-hidden="true" dangerouslySetInnerHTML={{ __html: p.logo }} />
              <span className="providerName">{p.name[lang]}</span>
            </button>
          ))}
          <button
            type="button"
            className="providerTile"
            aria-pressed={customActive}
            onClick={() => {
              setCustom(true);
              requestAnimationFrame(() => document.querySelector<HTMLInputElement>('[data-testid="ai-base-url"]')?.focus());
            }}
            data-testid="ai-provider-custom"
          >
            <span className="providerLogo" aria-hidden="true">
              <SlidersHorizontal size={20} strokeWidth={1.75} />
            </span>
            <span className="providerName">{tr("ai_custom")}</span>
          </button>
        </div>
      </SettingRow>
      <SettingRow stack title={tr("ai_base_url")}>
        <div className="rowField grow">
          <Input
            label={tr("ai_base_url")}
            type="url"
            spellCheck={false}
            placeholder="https://api.openai.com/v1"
            value={draft.aiBaseUrl}
            error={urlOk ? undefined : tr("ai_insecure_url")}
            onChange={(e) => onDraft({ aiBaseUrl: e.target.value })}
            onBlur={() => {
              onBlur();
              setListUrl(draft.aiBaseUrl);
            }}
            data-testid="ai-base-url"
          />
        </div>
      </SettingRow>
      <SettingRow
        stack
        title={tr("ai_model")}
        description={
          models.state === "error" ? (
            <span role="alert" data-testid="ai-models-error">
              {fill(tr("ai_models_failed"), { detail: models.detail })}
            </span>
          ) : undefined
        }
      >
        <div className="chipAdd">
          <div className="rowField grow">
            {models.state === "ready" && ids.length > 0 && !typing ? (
              <Combobox
                label={tr("ai_model")}
                options={options}
                value={draft.aiModel}
                placeholder={tr("ai_pick_model")}
                emptyMessage={tr("ai_no_model_match")}
                customLabel={(model) => fill(tr("ai_use_model"), { model })}
                clearLabel={tr("ai_clear_model")}
                onValueChange={(v) => void onCommit({ aiModel: v })}
                data-testid="ai-model-picker"
              />
            ) : (
              <Input
                label={tr("ai_model")}
                spellCheck={false}
                placeholder="model-name"
                value={draft.aiModel}
                onChange={(e) => onDraft({ aiModel: e.target.value })}
                onFocus={() => setTyping(true)}
                onBlur={() => {
                  setTyping(false);
                  onBlur();
                }}
                data-testid="ai-model"
              />
            )}
          </div>
          {models.state !== "idle" && (
            <IconButton
              label={tr("ai_models_refresh")}
              loading={models.state === "loading"}
              onClick={() => setReload((n) => n + 1)}
              data-testid="ai-models-refresh"
            >
              <RefreshCw size={16} strokeWidth={1.75} />
            </IconButton>
          )}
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
            if (key.trim() && address && urlOk) saveKey(key);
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
          <Button type="submit" variant="secondary" size="sm" loading={busy} disabled={!key.trim() || !address || !urlOk}>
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
