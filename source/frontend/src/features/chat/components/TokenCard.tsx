/**
 * Confirmation card for followed/unlisted token-list changes initiated from chat.
 * Nothing is saved until Confirm; the agent re-validates inputs and updates Rust storage.
 */
import { Icon } from "@/components/Icon";
import { useChatStore } from "../store";
import type { TokenCardEntry } from "../types";
import { MittensRow } from "./MessageRow";
import styles from "./ContactCard.module.css";

export function TokenCard({ entry }: { entry: TokenCardEntry }) {
  const confirmToken = useChatStore((s) => s.confirmToken);
  const dismissToken = useChatStore((s) => s.dismissToken);
  const pending = entry.status === "pending";
  const decided = entry.status === "saved" || entry.status === "refused" || entry.status === "dismissed";
  const title = "Followed tokens";

  return (
    <MittensRow>
      <section className={styles.card} data-status={entry.status} aria-label={title}>
        <header className={styles.header}>
          <span className={styles.icon} aria-hidden="true">
            <Icon name="filter" size={16} />
          </span>
          <span className={styles.kicker}>{title}</span>
        </header>
        <p className={styles.address}>{entry.label}</p>

        {pending || entry.status === "saving" ? (
          <>
            <p className={styles.hint}>Controls which ERC-20 transfers trigger notifications.</p>
            <div className={styles.buttons}>
              <button type="button" className={styles.secondary} disabled={!pending} onClick={() => void dismissToken(entry.id)}>
                Cancel
              </button>
              <button type="button" className={styles.primary} disabled={!pending} onClick={() => void confirmToken(entry.id)}>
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
