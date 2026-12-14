import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { LayoutGroup, motion, useReducedMotion } from "motion/react";
import { History, MonitorSmartphone, SlidersHorizontal, type LucideIcon } from "lucide-react";
import { Button } from "../components/arc/button/button";
import { motionTokens } from "../components/arc/motion-tokens";
import { fill, type Key, type Lang, type Tr } from "../i18n";
import type { Config } from "../lib/types";
import { DevicesSection } from "./DevicesSection";
import { GeneralSection } from "./GeneralSection";
import { HistorySection } from "./HistorySection";

type Section = "general" | "history" | "devices";
const SECTIONS: { id: Section; label: Key; icon: LucideIcon }[] = [
  { id: "general", label: "nav_general", icon: SlidersHorizontal },
  { id: "history", label: "nav_history", icon: History },
  { id: "devices", label: "nav_devices", icon: MonitorSmartphone },
];

/** What the history section shows. Limits are typed text until they're saved. */
export interface Draft {
  apps: string[];
  maxItems: string;
  retentionDays: string;
  /** Minutes before sensitive items are deleted; "off" keeps them. */
  sensitiveTtl: string;
  ocr: boolean;
}

function toLimit(s: string): number | null {
  const n = parseInt(s, 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

const BLANK: Config = {
  hotkey: null,
  excluded_apps: [],
  max_items: null,
  retention_days: null,
  sensitive_ttl_minutes: null,
  ocr_enabled: true,
};

// Pointly's settings window: a quiet sidebar whose selected section is the only
// raised thing in it, and one section at a time as flat rows on a surface.
// Every change saves itself; Done only leaves (after saving a limit still
// being typed).
export function Settings({
  tr,
  lang,
  os,
  onLang,
  onClose,
  onBindFlush,
  flash,
  refresh,
}: {
  tr: Tr;
  lang: Lang;
  os: string;
  onLang: (l: Lang) => void;
  onClose: () => void;
  onBindFlush: (fn: (() => Promise<void>) | null) => void;
  flash: (m: string) => void;
  refresh: () => void;
}) {
  const reduce = useReducedMotion();
  const [section, setSection] = useState<Section>("general");
  const [hotkey, setHotkey] = useState("");
  const [draft, setDraft] = useState<Draft>({ apps: [], maxItems: "", retentionDays: "", sensitiveTtl: "off", ocr: true });
  // The config as last written. Every save starts from it, so two quick edits
  // never overwrite each other with stale fields.
  const saved = useRef<Config>(BLANK);
  const limitsDirty = useRef(false);
  const writeChain = useRef(Promise.resolve());

  useEffect(() => {
    invoke<Config>("get_config").then((c) => {
      saved.current = { ...BLANK, ...c };
      setHotkey(c.hotkey ?? "");
      setDraft({
        apps: c.excluded_apps,
        maxItems: c.max_items?.toString() ?? "",
        retentionDays: c.retention_days?.toString() ?? "",
        sensitiveTtl: c.sensitive_ttl_minutes?.toString() ?? "off",
        ocr: c.ocr_enabled ?? true,
      });
    });
  }, []);

  // Writes run one after another, in the order they were made.
  function enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = writeChain.current.then(fn, fn);
    writeChain.current = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async function persist(patch: Partial<Config>) {
    const config = { ...saved.current, ...patch };
    try {
      const removed = await enqueue(() => invoke<number>("set_config", { config }));
      saved.current = config;
      refresh();
      if (removed > 0) flash(fill(tr("pruned"), { n: removed }));
    } catch {
      flash(tr("save_failed"));
      throw new Error("save failed");
    }
  }

  async function persistLimits() {
    if (!limitsDirty.current) return;
    // Claim the edit before the await: blur and Done can both fire, and the
    // second call must not write again or cancel the close.
    limitsDirty.current = false;
    try {
      await persist({ max_items: toLimit(draft.maxItems), retention_days: toLimit(draft.retentionDays) });
    } catch (e) {
      limitsDirty.current = true;
      throw e;
    }
  }

  useEffect(() => {
    onBindFlush(() => persistLimits());
    return () => onBindFlush(null);
  });

  function onDraft(p: Partial<Draft>) {
    const prev = draft;
    setDraft((d) => ({ ...d, ...p }));
    if (p.maxItems !== undefined || p.retentionDays !== undefined) {
      limitsDirty.current = true;
      return;
    }
    const patch: Partial<Config> = {};
    if (p.apps) patch.excluded_apps = p.apps;
    if (p.sensitiveTtl !== undefined) patch.sensitive_ttl_minutes = toLimit(p.sensitiveTtl);
    if (p.ocr !== undefined) patch.ocr_enabled = p.ocr;
    // A failed save puts the control back to what is actually stored.
    persist(patch).catch(() => setDraft(prev));
  }

  function onHotkey(accel: string) {
    // Only called once the shortcut is registered, so later saves keep it.
    saved.current = { ...saved.current, hotkey: accel.trim() || null };
    setHotkey(accel);
  }

  const current = SECTIONS.find((s) => s.id === section)!;

  return (
    <div
      className="settings"
      onKeyDown={(e) => {
        // Escape leaves settings, unless a dialog or the hotkey recorder has it.
        if (e.key !== "Escape" || document.querySelector('[role="dialog"]')) return;
        if (e.target instanceof HTMLElement && e.target.closest(".keyListen")) return;
        e.preventDefault();
        onClose();
      }}
    >
      <aside className="side">
        <LayoutGroup id="settings-nav">
          <nav aria-label={tr("settings")}>
            <ul className="navList">
              {SECTIONS.map(({ id, label, icon: Icon }) => {
                const active = id === section;
                return (
                  <li key={id}>
                    <button
                      type="button"
                      className="navItem"
                      aria-current={active ? "page" : undefined}
                      onClick={() => setSection(id)}
                      data-testid={`nav-${id}`}
                    >
                      {active && (
                        <motion.span
                          layoutId="settings-section"
                          className="navHighlight"
                          aria-hidden="true"
                          transition={reduce ? { duration: 0 } : motionTokens.spring.morph}
                        />
                      )}
                      <Icon size={16} strokeWidth={1.75} aria-hidden="true" />
                      <span className="navLabel">{tr(label)}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </nav>
        </LayoutGroup>
      </aside>

      <main className="content">
        <div className="contentScroll">
          <motion.div
            key={section}
            className="page"
            initial={reduce ? { opacity: 0 } : { opacity: 0, y: 14, filter: `blur(${motionTokens.blur.subtle}px)` }}
            animate={{ opacity: 1, y: 0, filter: "blur(0px)" }}
            transition={{ duration: motionTokens.duration.standard, ease: [...motionTokens.ease.enter] }}
          >
            <h2 className="paneTitle">{tr(current.label)}</h2>
            {section === "general" && (
              <GeneralSection tr={tr} lang={lang} os={os} onLang={onLang} hotkey={hotkey} onHotkey={onHotkey} flash={flash} />
            )}
            {section === "history" && (
              <HistorySection
                tr={tr}
                draft={draft}
                onDraft={onDraft}
                onLimitsBlur={() => void persistLimits().catch(() => {})}
                flash={flash}
                refresh={refresh}
              />
            )}
            {section === "devices" && <DevicesSection tr={tr} flash={flash} />}
          </motion.div>
        </div>
        <footer className="contentActions">
          <Button
            variant="primary"
            size="sm"
            // Keep the field focused so its blur-save cannot re-render between
            // mousedown and click and drop this close.
            onMouseDown={(e) => e.preventDefault()}
            onClick={onClose}
            data-testid="settings-done"
          >
            {tr("done")}
          </Button>
        </footer>
      </main>
    </div>
  );
}
