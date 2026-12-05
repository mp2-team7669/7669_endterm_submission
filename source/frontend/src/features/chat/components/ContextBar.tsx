import { Icon } from "@/components/Icon";
import styles from "./ContextBar.module.css";

/** "Editing Netflix   ✕" strip above the composer while the chat is about one item. */
export function ContextBar({ label, onClear }: { label: string; onClear: () => void }) {
  return (
    <div className={styles.bar} role="status">
      <span className={styles.label}>{label}</span>
      <button type="button" className={styles.clear} onClick={onClear} aria-label={`Stop ${label.toLowerCase()}`}>
        <Icon name="close" size={16} strokeWidth={2.4} />
      </button>
    </div>
  );
}
