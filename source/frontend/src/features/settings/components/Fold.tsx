import type { ReactNode } from "react";
import styles from "./SettingsPanel.module.css";

/** Phone build: settings are folded tighter than on desktop. */
export const PHONE = Boolean(import.meta.env.VITE_PAWS_PHONE);

/** Phone: secondary text or tools behind a closed <details>, so each section shows its controls first. Desktop: shown as before. */
export function Fold({ summary, children }: { summary: string; children: ReactNode }) {
  if (!PHONE) return <>{children}</>;
  return (
    <details className={styles.fold}>
      <summary>{summary}</summary>
      <div className={styles.foldBody}>{children}</div>
    </details>
  );
}
