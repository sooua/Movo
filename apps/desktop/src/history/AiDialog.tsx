import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Alert } from "../components/arc/alert/alert";
import { Button } from "../components/arc/button/button";
import { Dialog, DialogContent } from "../components/arc/dialog/dialog";
import { Input } from "../components/arc/input/input";
import SegmentedControl from "../components/arc/segmented-control/segmented-control";
import { fill, type Key, type Lang, type Tr } from "../i18n";
import type { Item } from "../lib/types";

type Action = "summarize" | "translate" | "rewrite" | "custom";
const ACTIONS: { value: Action; label: Key }[] = [
  { value: "summarize", label: "ai_summarize" },
  { value: "translate", label: "ai_translate" },
  { value: "rewrite", label: "ai_rewrite" },
  { value: "custom", label: "ai_custom" },
];

/** Backend error codes that have their own message. */
const KNOWN: Record<string, Key> = {
  ai_not_configured: "ai_not_configured",
  ai_sensitive: "ai_sensitive",
  ai_no_text: "ai_no_text",
  ai_insecure_url: "ai_insecure_url",
};

/**
 * Pick an AI action for an item and run it. The result opens in the edit
 * dialog, where it can be changed, pasted, copied or saved as a snippet.
 */
export function AiDialog({
  tr,
  lang,
  item,
  onClose,
  onResult,
}: {
  tr: Tr;
  lang: Lang;
  /** Item to work on; null keeps the dialog closed. */
  item: Item | null;
  onClose: () => void;
  onResult: (text: string) => void;
}) {
  const [action, setAction] = useState<Action>("summarize");
  const [prompt, setPrompt] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (item) setError(null);
  }, [item]);

  const needsPrompt = action === "custom" && !prompt.trim();

  async function run() {
    if (!item || needsPrompt) return;
    setBusy(true);
    setError(null);
    try {
      const text = await invoke<string>("ai_run", {
        id: item.id,
        action,
        prompt: action === "custom" ? prompt : null,
        lang,
      });
      onClose();
      onResult(text);
    } catch (e) {
      const code = String(e);
      setError(KNOWN[code] ? tr(KNOWN[code]) : fill(tr("ai_failed"), { detail: code }));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={item != null} onOpenChange={(o) => !o && !busy && onClose()}>
      <DialogContent title={tr("ai_title")} description={tr("ai_desc")}>
        <form
          className="dialogForm"
          onSubmit={(e) => {
            e.preventDefault();
            run();
          }}
        >
          <SegmentedControl
            label={tr("ai_action")}
            fullWidth
            value={action}
            options={ACTIONS.map((a) => ({ value: a.value, label: tr(a.label) }))}
            onValueChange={(v: string) => setAction(v as Action)}
          />
          {action === "custom" && (
            <Input
              label={tr("ai_prompt")}
              autoFocus
              placeholder={tr("ai_prompt_placeholder")}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              data-testid="ai-prompt"
            />
          )}
          <Alert open={error != null} tone="danger" title={error ?? ""} />
          <div className="dialogActions">
            <Button type="button" variant="secondary" size="sm" disabled={busy} onClick={onClose}>
              {tr("cancel")}
            </Button>
            <Button type="submit" variant="primary" size="sm" loading={busy} disabled={needsPrompt} data-testid="ai-run">
              {tr("ai_run")}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
