import { useCallback, useId, useRef, useState, type ReactNode } from "react";
import { useDismiss } from "@/hooks/useDismiss";
import styles from "./Popover.module.css";

interface PopoverProps {
  /** Renders the trigger button's content. */
  trigger: ReactNode;
  triggerClassName?: string;
  triggerLabel?: string;
  /** "bottom-start" / "bottom-end": opens below (header). "top-end": opens above, right-aligned (composer). */
  placement?: "bottom-start" | "bottom-end" | "top-end";
  panelClassName?: string;
  onOpenChange?: (open: boolean) => void;
  /** Panel content; call `close()` after a choice. */
  children: (close: () => void) => ReactNode;
}

/** A button that opens a floating panel. Closes on outside click and Escape. */
export function Popover({ trigger, triggerClassName, triggerLabel, placement = "bottom-start", panelClassName, onOpenChange, children }: PopoverProps) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const ref = useRef<HTMLDivElement>(null);
  const close = useCallback(() => {
    setOpen(false);
    onOpenChange?.(false);
  }, [onOpenChange]);
  useDismiss(ref, open, close);

  return (
    <div className={styles.wrap} ref={ref}>
      <button
        type="button"
        className={triggerClassName}
        aria-label={triggerLabel}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => {
          const next = !open;
          setOpen(next);
          onOpenChange?.(next);
        }}
      >
        {trigger}
      </button>
      {open && (
        <div id={panelId} role="dialog" aria-label={triggerLabel} className={[styles.panel, styles[placement], panelClassName].filter(Boolean).join(" ")}>
          {children(close)}
        </div>
      )}
    </div>
  );
}
