import { Modal } from "@/components/Modal";
import { useLlmFallbackStore } from "@/store/llmFallbackStore";
import styles from "./LlmFallbackDialog.module.css";

const COPY = {
  nearKey: {
    title: "The PAWS node can't answer this",
    description: "Use your own NEAR AI key for it instead?",
    text: "NEAR AI still answers over Tor, attested and end-to-end encrypted. The difference is privacy: with your own key, NEAR sees the request come from your account, where your zkAPI note keeps your requests unlinkable.",
    yes: "Use my NEAR AI key",
  },
  openRouter: {
    title: "NEAR AI isn't available",
    description: "Use your OpenRouter key for it instead?",
    text: "OpenRouter answers over Tor, but it has no attestation or end-to-end encryption. Your question is still masked (no addresses, amounts or names), yet OpenRouter and the model provider behind it can read it.",
    yes: "Use OpenRouter",
  },
} as const;

/** Asked before each step of the fallback order (@paws/core/llm/fallbackOrder): nothing is sent there before a yes. */
export function LlmFallbackDialog() {
  const question = useLlmFallbackStore((s) => s.question);
  const answer = useLlmFallbackStore((s) => s.answer);
  const copy = COPY[question?.kind ?? "openRouter"];
  return (
    <Modal open={question !== null} onClose={() => answer(false)} title={copy.title} description={copy.description}>
      <p className={styles.text}>{copy.text}</p>
      {question && <p className={styles.text}>Why: {question.reason}</p>}
      <div className={styles.actions}>
        <button type="button" className={styles.secondary} onClick={() => answer(false)}>
          Don't send
        </button>
        <button type="button" className={styles.primary} onClick={() => answer(true)} autoFocus>
          {copy.yes}
        </button>
      </div>
    </Modal>
  );
}
