/**
 * The conversation: every message so far, oldest at the top, and the thinking dots while Mittens
 * works on a reply. Scrolls to the newest message whenever one arrives.
 *
 * Security checks that couldn't run (a local model isn't installed) are named once, in a note above
 * the messages, from the latest reply. A reply repeats them only when its list differs from the note,
 * so each reply's record stays accurate without the same line under every message.
 *
 * A setting saved after its reply was shown (e.g. "Saved: amounts in INR.") arrives as a note of its own.
 * A contact from chat waiting for approval is a card of its own (ContactCard.tsx), usable until it is decided.
 */
import { useEffect, useRef } from "react";
import { Icon } from "@/components/Icon";
import { useChatStore } from "../store";
import { ContactCard } from "./ContactCard";
import { DevTrace } from "./DevTrace";
import { LimitCard } from "./LimitCard";
import { AlertCard } from "./AlertCard";
import { TokenCard } from "./TokenCard";
import { SafetyCard } from "./SafetyCard";
import { MittensRow, UserMessage, ThinkingBubble } from "./MessageRow";
import { MittensReply } from "./MittensReply";
import styles from "./Conversation.module.css";
import { DEV_STEPS } from "@/lib/devSteps";

/** Order-independent key for a list of check names. */
const checksKey = (names: string[]) => [...names].sort().join("|");

export function Conversation() {
  const messages = useChatStore((s) => s.messages);
  const thinking = useChatStore((s) => s.thinking);
  const stage = useChatStore((s) => s.stage); // DEV ONLY, TODO(frontend): remove
  const liveTrace = useChatStore((s) => s.liveTrace); // DEV ONLY, TODO(frontend): remove
  const listRef = useRef<HTMLOListElement>(null);
  const latestReply = [...messages].reverse().find((m) => m.role === "mittens");
  // Only the newest reply's buttons can still be used (a late note after it doesn't count).
  const lastReplyId = latestReply?.id;
  const unchecked = latestReply?.role === "mittens" ? latestReply.unchecked : [];
  const noteKey = checksKey(unchecked);

  useEffect(() => {
    const list = listRef.current;
    list?.scrollTo({ top: list.scrollHeight, behavior: "smooth" });
  }, [messages.length, thinking]);

  return (
    <>
      {unchecked.length > 0 && import.meta.env.VITE_PAWS_PHONE ? (
        // Phone: the headline stays visible, which checks are off opens below it (the chat panel is short).
        <details className={`${styles.unchecked} ${styles.uncheckedPhone}`} role="note">
          <summary>
            <Icon name="info" size={16} />
            <span>Some security checks are off</span>
            <Icon name="chevronDown" size={16} className={styles.uncheckedChevron} />
          </summary>
          <p>Off on this device: {unchecked.join(", ")}. Replies go out without them.</p>
        </details>
      ) : unchecked.length > 0 && (
        <p className={styles.unchecked} role="note">
          <Icon name="info" size={16} />
          <span>Some security checks are off on this device: {unchecked.join(", ")}. Replies go out without them.</span>
        </p>
      )}
      <ol ref={listRef} className={styles.list} role="log" aria-label="Conversation with Mittens" aria-live="polite">
        {messages.map((m) =>
          m.role === "user" ? (
            <UserMessage key={m.id} text={m.text} sentAt={m.sentAt} />
          ) : m.role === "note" ? (
            <li key={m.id} className={styles.note}>
              {m.text}
            </li>
          ) : m.role === "contact" ? (
            <ContactCard key={m.id} entry={m} />
          ) : m.role === "paused_trace" ? (
            DEV_STEPS && m.devTrace.length > 0 ? (
              <MittensRow key={m.id}>
                <DevTrace entries={m.devTrace} />
              </MittensRow>
            ) : null
          ) : m.role === "safety" ? (
            <SafetyCard key={m.id} entry={m} />
          ) : m.role === "limit" ? (
            <LimitCard key={m.id} entry={m} />
          ) : m.role === "alert" ? (
            <AlertCard key={m.id} entry={m} />
          ) : m.role === "token" ? (
            <TokenCard key={m.id} entry={m} />
          ) : (
            <MittensReply key={m.id} message={m} latest={m.id === lastReplyId} showUnchecked={checksKey(m.unchecked) !== noteKey} />
          ),
        )}
        {thinking && <ThinkingBubble stage={stage} liveTrace={DEV_STEPS ? liveTrace : undefined} />}
      </ol>
    </>
  );
}
