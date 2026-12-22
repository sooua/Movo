import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { motion, useAnimate, useReducedMotion } from "motion/react";
import { Lock } from "lucide-react";
import { Button } from "../components/arc/button/button";
import { Input } from "../components/arc/input/input";
import { motionTokens } from "../components/arc/motion-tokens";
import type { Tr } from "../i18n";

// App-lock screen: shown instead of history when a PIN is set and the overlay
// has just been summoned. Unlocks the current session only (re-locks on next
// summon). The PIN gates the UI; the local DB is plaintext by design.
export function PinGate({ tr, onUnlock }: { tr: Tr; onUnlock: () => void }) {
  const reduce = useReducedMotion();
  const [pin, setPin] = useState("");
  const [err, setErr] = useState(false);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  // Hiding the window replaces this gate; a check still running then must not
  // unlock the one that took its place.
  const live = useRef(false);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  const [field, animate] = useAnimate<HTMLDivElement>();

  async function submit() {
    if (!pin) return;
    setBusy(true);
    const ok = await invoke<boolean>("verify_pin", { pin }).catch(() => false);
    if (!live.current) return;
    setBusy(false);
    if (ok) onUnlock();
    else {
      setErr(true);
      setPin("");
      // Ready for the next try, however this one was sent.
      input.current?.focus();
      if (!reduce) animate(field.current, { x: [0, -6, 5, -3, 0] }, { duration: 0.28 });
    }
  }

  return (
    <div className="lockStage">
      <motion.form
        className="lockCard"
        initial={reduce ? { opacity: 0 } : { opacity: 0, y: 10, scale: 0.97 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        transition={reduce ? { duration: motionTokens.duration.instant } : motionTokens.spring.smooth}
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <span className="lockIcon">
          <Lock size={20} strokeWidth={1.75} aria-hidden="true" />
        </span>
        <h1 className="lockTitle">{tr("app_locked")}</h1>
        <div ref={field}>
        <Input
          ref={input}
          label={tr("pin_enter")}
          type="password"
          inputMode="numeric"
          autoFocus
          autoComplete="off"
          value={pin}
          error={err ? tr("pin_wrong") : undefined}
          onChange={(e) => {
            setPin(e.target.value);
            setErr(false);
          }}
          data-testid="pin-input"
        />
        </div>
        <Button type="submit" variant="primary" loading={busy} disabled={!pin}>
          {tr("unlock")}
        </Button>
      </motion.form>
    </div>
  );
}
