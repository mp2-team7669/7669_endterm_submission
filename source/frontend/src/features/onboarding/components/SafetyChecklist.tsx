import styles from "../onboarding.module.css";

/** Tick boxes the user must all confirm (phrase warning, import anti-scam checks). */
export function SafetyChecklist({ items, checked, onChange }: { items: string[]; checked: boolean[]; onChange: (checked: boolean[]) => void }) {
  return (
    <div className={styles.stack}>
      {items.map((label, i) => (
        <label key={label} className={styles.check}>
          <input type="checkbox" checked={checked[i] ?? false} onChange={(e) => onChange(items.map((_, k) => (k === i ? e.target.checked : (checked[k] ?? false))))} />
          {label}
        </label>
      ))}
    </div>
  );
}

export const allChecked = (items: unknown[], checked: boolean[]) => items.every((_, i) => checked[i]);
