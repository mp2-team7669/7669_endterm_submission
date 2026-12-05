import { useState } from "react";
import { Icon } from "@/components/Icon";
import { Modal } from "@/components/Modal";
import { KEYED_LABELS, KEYLESS_LABELS, useWebSearchStore, type KeylessProvider } from "@/store/webSearchStore";
import styles from "./LlmFallbackDialog.module.css";

const KEYLESS = Object.keys(KEYLESS_LABELS) as KeylessProvider[];

/** Asked before Mittens' first web search in a chat: nothing is sent to a search service before the user picks one. */
export function WebSearchDialog() {
  const question = useWebSearchStore((s) => s.question);
  const answer = useWebSearchStore((s) => s.answer);
  const [keyless, setKeyless] = useState<KeylessProvider>("duckduckgo");
  return (
    <Modal open={question !== null} onClose={() => answer(null)} title="Search the web?" description="Mittens wants to look this up online.">
      {question && (
        <>
          <p className={styles.text}>
            Query: <q>{question.query}</q>
          </p>
          <p className={styles.text}>
            {question.keyed
              ? `Your ${KEYED_LABELS[question.keyed]} key sends it over Tor to ${KEYED_LABELS[question.keyed]}, under your account.`
              : "No web search key is set in Settings › AI fallback."}{" "}
            A keyless service gets it over Tor with no account, but it is less private and its results may be malicious. Results are checked before Mittens reads them either way.
          </p>
          <label className={styles.field}>
            <span>Keyless service</span>
            <span className={styles.selectWrap}>
              <select value={keyless} onChange={(e) => setKeyless(e.target.value as KeylessProvider)}>
                {KEYLESS.map((p) => (
                  <option key={p} value={p}>
                    {KEYLESS_LABELS[p]}
                  </option>
                ))}
              </select>
              <Icon name="chevronDown" size={14} strokeWidth={2.4} />
            </span>
          </label>
        </>
      )}
      <div className={styles.actions}>
        <button type="button" className={styles.secondary} onClick={() => answer(null)}>
          Cancel
        </button>
        <button type="button" className={styles.secondary} onClick={() => answer(keyless)} autoFocus={!question?.keyed}>
          Use {KEYLESS_LABELS[keyless]}
        </button>
        {question?.keyed && (
          <button type="button" className={styles.primary} onClick={() => answer("keyed")} autoFocus>
            Use {KEYED_LABELS[question.keyed]}
          </button>
        )}
      </div>
    </Modal>
  );
}
