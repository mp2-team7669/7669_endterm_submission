/**
 * A contact from chat waiting for your approval (goal contact-approval): the name (you can edit it),
 * the full address in groups of four, any warning, and Save / Don't save. Nothing is saved until Save,
 * and the agent checks everything again first, so the card can still say no. Once decided, the card
 * shows what happened and its buttons are gone. Text is always rendered as text, never as HTML.
 */
import { useId, useState } from "react";
import { Icon } from "@/components/Icon";
import { useChatStore } from "../store";
import type { ContactCardEntry } from "../types";
import { MittensRow } from "./MessageRow";
import styles from "./ContactCard.module.css";

/** "0x5290 8400 0985 …": the whole address, four characters at a time, so it can be compared by eye. */
export function groupAddress(address: string): string {
  const hex = address.slice(2);
  return `0x${hex.slice(0, 4)} ${(hex.slice(4).match(/.{1,4}/gu) ?? []).join(" ")}`.trim();
}

export function ContactCard({ entry }: { entry: ContactCardEntry }) {
  const saveContact = useChatStore((s) => s.saveContact);
  const dismissContact = useChatStore((s) => s.dismissContact);
  const [name, setName] = useState(entry.name);
  const nameId = useId();
  const pending = entry.status === "pending";
  const decided = entry.status === "saved" || entry.status === "refused" || entry.status === "dismissed";

  return (
    <MittensRow>
      <section className={styles.card} data-status={entry.status} aria-label="Save this contact?">
        <header className={styles.header}>
          <span className={styles.icon} aria-hidden="true">
            <Icon name="contact" size={16} />
          </span>
          <span className={styles.kicker}>Save this contact?</span>
        </header>

        <label className={styles.label} htmlFor={nameId}>
          Name
        </label>
        <input
          id={nameId}
          className={styles.input}
          value={name}
          maxLength={64}
          disabled={!pending}
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => setName(e.target.value)}
        />

        <span className={styles.label}>Address</span>
        <code className={styles.address} aria-label={`Address ${entry.address}`}>
          {groupAddress(entry.address)}
        </code>

        {entry.warning && pending && (
          <p className={styles.warning} role="note">
            <Icon name="info" size={16} />
            <span>{entry.warning}</span>
          </p>
        )}

        {pending || entry.status === "saving" ? (
          <>
            <p className={styles.hint}>Saving checks the address again first.</p>
            <div className={styles.buttons}>
              <button type="button" className={styles.secondary} disabled={!pending} onClick={() => void dismissContact(entry.id)}>
                Don't save
              </button>
              <button type="button" className={styles.primary} disabled={!pending || !name.trim()} onClick={() => void saveContact(entry.id, name)}>
                {entry.status === "saving" ? "Saving…" : "Save"}
              </button>
            </div>
          </>
        ) : null}

        {decided && (
          <p className={styles.result} data-ok={entry.status === "saved"} role="status">
            {entry.status !== "dismissed" && <Icon name={entry.status === "saved" ? "check" : "close"} size={16} />}
            <span>{entry.status === "dismissed" ? "Not saved." : entry.line}</span>
          </p>
        )}
      </section>
    </MittensRow>
  );
}
