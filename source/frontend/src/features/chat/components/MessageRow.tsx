/**
 * The layout of one line of the conversation: your messages on the right in an indigo bubble (with
 * the time you sent it next to the copy button), Mittens' on the left in a borderless box (80% of the
 * width, no avatar), each with a copy button underneath. Also the
 * "Mittens is thinking" bubble. What goes inside a Mittens reply is MittensReply.tsx.
 */
import type { ReactNode } from "react";
import { enter, motion } from "@/components/motion";
import { PawLoader } from "@/features/animations";
import { CopyButton } from "./CopyButton";
import { DevTrace } from "./DevTrace";
import { ConnectionWait } from "./ConnectionStatus";
import { DEV_STEPS } from "@/lib/devSteps";
import type { DevTraceEntry } from "@/workers/devStages";
import styles from "./MessageRow.module.css";

/** "3:42 pm" in this computer's locale; the full date and time on hover. */
const timeOf = (ms: number) => new Date(ms).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });

/** Your message. Plain text, line breaks kept. */
export function UserMessage({ text, sentAt }: { text: string; sentAt: number }) {
  return (
    <motion.li className={styles.user} {...enter()}>
      <p className={styles.userBubble}>{text}</p>
      <div className={styles.actions}>
        <time className={styles.time} dateTime={new Date(sentAt).toISOString()} title={new Date(sentAt).toLocaleString()}>
          {timeOf(sentAt)}
        </time>
        <CopyButton text={text} label="Copy your message" />
      </div>
    </motion.li>
  );
}

interface MittensRowProps {
  children: ReactNode;
  /** Tints the bubble for blocked and error replies. */
  tone?: "blocked" | "error" | undefined;
  /** The reply's text, for the copy button under it; none while Mittens is thinking. */
  copy?: string | undefined;
}

/** A Mittens line: the reply, then its copy button. */
export function MittensRow({ children, tone, copy }: MittensRowProps) {
  return (
    <motion.li className={styles.mittens} {...enter()}>
      <div className={styles.mittensColumn}>
        <div className={styles.mittensBubble} data-tone={tone}>
          {children}
        </div>
        {copy && (
          <div className={styles.actions}>
            <CopyButton text={copy} label="Copy Mittens' reply" />
          </div>
        )}
      </div>
    </motion.li>
  );
}

/**
 * Three dots while Mittens works on a reply. Dev builds also show the pipeline step under them
 * (`stage`, from workers/devStages.ts). TODO(frontend): remove the stage line before release.
 */
export function ThinkingBubble({ stage = null, liveTrace }: { stage?: string | null; liveTrace?: DevTraceEntry[] }) {
  return (
    <MittensRow>
      {DEV_STEPS && (liveTrace?.length || stage) && <DevTrace entries={liveTrace ?? []} liveStage={stage} />}
      <span className={styles.dots} role="status" aria-label="Mittens is thinking">
        <PawLoader size={28} />
      </span>
      {!DEV_STEPS && stage && (
        <span className={styles.stage} aria-live="polite">
          {stage}
        </span>
      )}
      <ConnectionWait />
    </MittensRow>
  );
}
