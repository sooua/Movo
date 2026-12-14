import type { ReactNode } from "react";
import { Button, type ButtonProps } from "../components/arc/button/button";
import { Tooltip } from "../components/arc/tooltip/tooltip";

/** A square ghost button that names itself in a tooltip and to assistive tech. */
export function IconButton({
  label,
  children,
  side = "bottom",
  className,
  variant = "ghost",
  ...props
}: Omit<ButtonProps, "children" | "aria-label"> & { label: string; children: ReactNode; side?: "top" | "bottom" | "left" | "right" }) {
  return (
    <Tooltip content={label} side={side}>
      <Button
        {...props}
        variant={variant}
        size="sm"
        aria-label={label}
        className={["iconBtn", className].filter(Boolean).join(" ")}
      >
        {children}
      </Button>
    </Tooltip>
  );
}
