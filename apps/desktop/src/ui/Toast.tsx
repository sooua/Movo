import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { Button } from "../components/arc/button/button";
import { motionTokens } from "../components/arc/motion-tokens";

export interface Notice {
  text: string;
  /** Optional follow-up, such as Undo after a delete. */
  actionLabel?: string;
  onAction?: () => void;
}

/** A short status line that rises from the bottom edge and leaves on its own. */
export function Toast({ notice }: { notice: Notice | null }) {
  const reduce = useReducedMotion();
  return (
    <div className="toastLayer" aria-live="polite">
      <AnimatePresence>
        {notice && (
          <motion.div
            key={notice.text}
            className="toast"
            role="status"
            initial={reduce ? { opacity: 0 } : { opacity: 0, y: 12, scale: 0.96, filter: `blur(${motionTokens.blur.subtle}px)` }}
            animate={{ opacity: 1, y: 0, scale: 1, filter: "blur(0px)" }}
            exit={reduce ? { opacity: 0 } : { opacity: 0, y: 6, scale: 0.98, transition: { duration: motionTokens.duration.fast, ease: [...motionTokens.ease.standard] } }}
            transition={reduce ? { duration: motionTokens.duration.instant } : { default: motionTokens.spring.smooth, opacity: { duration: motionTokens.duration.fast } }}
          >
            <span>{notice.text}</span>
            {notice.actionLabel && notice.onAction && (
              <Button variant="ghost" size="sm" className="toastAction" onClick={notice.onAction}>
                {notice.actionLabel}
              </Button>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
