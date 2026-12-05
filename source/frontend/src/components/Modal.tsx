import { useEffect, useId, useRef, type ReactNode } from "react";
import { animate } from "motion/react";
import { PHONE } from "@/lib/phone";
import { Icon } from "./Icon";
import styles from "./Modal.module.css";

interface ModalProps {
  open: boolean;
  onClose: () => void;
  title: string;
  /** Shown before the title (e.g. a lock on the PIN prompt). */
  icon?: ReactNode;
  /** Line under the title. */
  description?: ReactNode;
  /** "sm": confirmation dialogs. "md": reading (e.g. terms). "lg": wide content like tables. */
  size?: "sm" | "md" | "lg";
  /** Show the ✕ in the corner (confirmation dialogs rely on their buttons instead). */
  showClose?: boolean;
  /** "dark": the app behind goes dark and blurred, for steps that need full attention (entering a PIN). */
  backdrop?: "dim" | "dark";
  children?: ReactNode;
}

/**
 * Centered dialog on a dimmed backdrop, built on the native <dialog> element, so focus is
 * kept inside and Escape closes it. Clicking the backdrop closes it too.
 */
export function Modal({ open, onClose, title, icon, description, size = "sm", showClose = false, backdrop = "dim", children }: ModalProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
      if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
      // The phone's dialogs are bottom sheets (Modal.module.css): they rise from the bottom edge.
      if (PHONE) animate(dialog, { y: ["100%", "0%"] }, { type: "spring", stiffness: 380, damping: 38 });
      else animate(dialog, { opacity: [0, 1], scale: [0.96, 1] }, { duration: 0.2, ease: "easeOut" });
    }
    if (!open && dialog.open) dialog.close();
  }, [open]);

  return (
    <dialog
      ref={ref}
      className={`${styles.dialog} ${styles[size]} ${backdrop === "dark" ? styles.dark : ""}`}
      aria-labelledby={titleId}
      onCancel={(e) => {
        e.preventDefault(); // keep React state the source of truth
        onClose();
      }}
      onClick={(e) => {
        if (e.target === ref.current) onClose(); // the backdrop is the dialog element itself
      }}
    >
      {open && (
        <div className={styles.content}>
          <div className={styles.header}>
            <h2 id={titleId} className={styles.title}>
              {icon}
              {title}
            </h2>
            {showClose && (
              <button type="button" className={styles.close} onClick={onClose} aria-label="Close">
                <Icon name="close" size={18} strokeWidth={2.2} />
              </button>
            )}
          </div>
          {/* Desktop: `display: contents`, so the layout is as before. Phone: the only part that scrolls. */}
          <div className={styles.body}>
            {description && <p className={styles.description}>{description}</p>}
            {children}
          </div>
        </div>
      )}
    </dialog>
  );
}
