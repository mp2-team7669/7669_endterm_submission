import { PHONE } from "../layout/StepScreen";
import styles from "../onboarding.module.css";

export type TaskState = "pending" | "running" | "done" | "failed";

/** "Setting things up…" checklist: one line per task with its state. */
export function SetupProgress({ tasks }: { tasks: { label: string; state: TaskState }[] }) {
  // Phone frames use plain glyphs (✓ in green) instead of emoji.
  const icon = (s: TaskState) => (PHONE ? { done: "✓", running: "…", failed: "✕", pending: "" } : { done: "✅", running: "⏳", failed: "❌", pending: "○" })[s];
  return (
    <ul className={styles.progressList}>
      {tasks.map((t) => (
        <li key={t.label}>
          <span aria-hidden className={styles[`task_${t.state}`]}>{icon(t.state)}</span>
          <span>{t.label}</span>
        </li>
      ))}
    </ul>
  );
}
