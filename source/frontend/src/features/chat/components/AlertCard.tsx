/**
 * A price alert from chat (goal 261130-price-alerts), waiting for your OK: the agent's fixed line
 * ("Alert when ETH below $1,500", "Delete: …", "ETH below $1,500 → ETH below $1,400") and Cancel /
 * Confirm. Nothing is saved until Confirm; the agent checks the values again, then Rust. Text is text.
 */
import { Icon } from "@/components/Icon";
import { useChatStore } from "../store";
import type { AlertCardEntry } from "../types";
import { MittensRow } from "./MessageRow";
import styles from "./ContactCard.module.css";

export function AlertCard({ entry }: { entry: AlertCardEntry }) {
  const confirmAlert = useChatStore((s) => s.confirmAlert);
  const dismissAlert = useChatStore((s) => s.dismissAlert);
  const pending = entry.status === "pending";
  const decided = entry.status === "saved" || entry.status === "refused" || entry.status === "dismissed";
  const title = "Price alert";

  return (
    <MittensRow>
      <section className={styles.card} data-status={entry.status} aria-label={title}>
        <header className={styles.header}>
          <span className={styles.icon} aria-hidden="true">
            <Icon name="dollar" size={16} />
          </span>
          <span className={styles.kicker}>{title}</span>
        </header>
        <p className={styles.address}>{entry.label}</p>

        {pending || entry.status === "saving" ? (
          <>
            <p className={styles.hint}>Checked while PAWS is open.</p>
            <div className={styles.buttons}>
              <button type="button" className={styles.secondary} disabled={!pending} onClick={() => void dismissAlert(entry.id)}>
                Cancel
              </button>
              <button type="button" className={styles.primary} disabled={!pending} onClick={() => void confirmAlert(entry.id)}>
                {entry.status === "saving" ? "Saving…" : "Confirm"}
              </button>
            </div>
          </>
        ) : null}

        {decided && (
          <p className={styles.result} data-ok={entry.status === "saved"} role="status">
            {entry.status !== "dismissed" && <Icon name={entry.status === "saved" ? "check" : "close"} size={16} />}
            <span>{entry.status === "dismissed" ? "Nothing changed." : entry.line}</span>
          </p>
        )}
      </section>
    </MittensRow>
  );
}
