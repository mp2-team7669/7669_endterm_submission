/**
 * A safety warning made less strict from chat, waiting for your OK: the change the agent worked out
 * ("Warn on sends above: 0.005 → 0.05 ETH") and Cancel / Confirm. With several options ("stop warning
 * me") you pick one first. Nothing changes until Confirm, and the agent checks the setting again first,
 * so the card can still say no. Text is rendered as text.
 */
import { useId, useState } from "react";
import { Icon } from "@/components/Icon";
import { useChatStore } from "../store";
import type { SafetyCardEntry } from "../types";
import { MittensRow } from "./MessageRow";
import styles from "./ContactCard.module.css";

export function SafetyCard({ entry }: { entry: SafetyCardEntry }) {
  const confirmSafety = useChatStore((s) => s.confirmSafety);
  const dismissSafety = useChatStore((s) => s.dismissSafety);
  const single = entry.options.length === 1;
  const [choice, setChoice] = useState<number | null>(single ? 0 : null);
  const group = useId();
  const pending = entry.status === "pending";
  const decided = entry.status === "saved" || entry.status === "refused" || entry.status === "dismissed";
  const title = single ? "Change this safety warning?" : "Which warning should I change?";

  return (
    <MittensRow>
      <section className={styles.card} data-status={entry.status} aria-label={title}>
        <header className={styles.header}>
          <span className={styles.icon} aria-hidden="true">
            <Icon name="lock" size={16} />
          </span>
          <span className={styles.kicker}>{title}</span>
        </header>
        {single ? (
          <p className={styles.address}>{entry.options[0]}</p>
        ) : (
          <fieldset className={styles.options} disabled={!pending}>
            <legend className="visually-hidden">{title}</legend>
            {entry.options.map((label, i) => (
              <label key={label} className={styles.option}>
                <input type="radio" name={group} checked={choice === i} onChange={() => setChoice(i)} />
                <span>{label}</span>
              </label>
            ))}
          </fieldset>
        )}

        {pending || entry.status === "saving" ? (
          <>
            <p className={styles.hint}>This makes a warning less strict.</p>
            <div className={styles.buttons}>
              <button type="button" className={styles.secondary} disabled={!pending} onClick={() => void dismissSafety(entry.id)}>
                Cancel
              </button>
              <button type="button" className={styles.primary} disabled={!pending || choice === null} onClick={() => choice !== null && void confirmSafety(entry.id, choice)}>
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
