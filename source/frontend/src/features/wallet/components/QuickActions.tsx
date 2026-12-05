import { Icon, type IconName } from "@/components/Icon";
import styles from "./QuickActions.module.css";

export type QuickAction = "buy" | "swap" | "send" | "receive" | "pay" | "gift";

/** Send and Swap are the big tiles; Receive, Buy and Gift sit in a row under them. "pay" opens from Send's form. */
const actions: { id: QuickAction; label: string; icon: IconName; big?: boolean; tone?: "green" | "red" }[] = [
  { id: "send", label: "Send", icon: "arrowUpRight", big: true, tone: "green" },
  { id: "swap", label: "Swap", icon: "swap", big: true, tone: "red" },
  { id: "receive", label: "Receive", icon: "arrowDownLeft", tone: "red" },
  { id: "buy", label: "Buy", icon: "dollar" },
  { id: "gift", label: "Gift", icon: "gift", tone: "green" },
];

/** The quick action tiles under the balance. */
export function QuickActions({ onAction }: { onAction: (action: QuickAction) => void }) {
  return (
    <div className={styles.grid}>
      {actions.map((a) => (
        <button key={a.id} type="button" className={a.big ? `${styles.tile} ${styles.big}` : styles.tile} onClick={() => onAction(a.id)}>
          <Icon name={a.icon} size={a.big ? 32 : 24} className={a.tone ? `${styles.icon} ${styles[a.tone]}` : styles.icon} />
          <span>{a.label}</span>
        </button>
      ))}
    </div>
  );
}
