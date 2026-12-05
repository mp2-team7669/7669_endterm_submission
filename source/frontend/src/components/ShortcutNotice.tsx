import { useEffect, useState } from "react";
import { SHORTCUT_BLOCKED } from "@/lib/lockdown";
import styles from "./ShortcutNotice.module.css";

/** How long the notice stays. Another blocked shortcut replaces it and starts the time again. */
export const NOTICE_MS = 2_000;

/** The line for a blocked shortcut: "Reload is turned off in PAWS." */
export const shortcutNoticeText = (label: string): string => `${label} is turned off in PAWS.`;

/**
 * A short notice when the user presses a browser shortcut the app has turned off (lib/lockdown.ts).
 * One at a time, never stacked; read out by screen readers (aria-live).
 */
export function ShortcutNotice() {
  const [label, setLabel] = useState<string | null>(null);

  useEffect(() => {
    const onBlocked = (e: Event) => {
      if (e instanceof CustomEvent && typeof e.detail === "string") setLabel(e.detail);
    };
    window.addEventListener(SHORTCUT_BLOCKED, onBlocked);
    return () => window.removeEventListener(SHORTCUT_BLOCKED, onBlocked);
  }, []);

  useEffect(() => {
    if (!label) return;
    const t = setTimeout(() => setLabel(null), NOTICE_MS);
    return () => clearTimeout(t);
  }, [label]);

  return (
    <div className={styles.region} aria-live="polite">
      {label && (
        <div key={label} className={styles.notice} role="status">
          {shortcutNoticeText(label)}
        </div>
      )}
    </div>
  );
}
