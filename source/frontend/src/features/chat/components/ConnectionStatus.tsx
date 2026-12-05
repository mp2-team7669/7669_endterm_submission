/**
 * Where the PAWS node's paid connection stands (store/llmConnectionStore.ts), with NEAR AI · zkAPI picked:
 *   ConnectionStatus  a line under the composer: ready, connecting (with the seconds so far), refreshing, or not yet.
 *   ConnectionWait    in the thinking bubble: a message that needs the model waits for the connection, and says so.
 * Typing and Send stay open (a reply built by code needs no model); nothing here is shown for other model choices.
 */
import { useEffect, useState } from "react";
import { useAssistantStore } from "@/store/assistantStore";
import { useLlmConnectionStore } from "@/store/llmConnectionStore";
import styles from "./ConnectionStatus.module.css";

/** The slowest setup seen live is ~90 s; the bar fills toward it and never claims done before "open". */
const TYPICAL_SETUP_S = 60;

function useSecondsSince(since: number | null): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (since === null) return;
    const t = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(t);
  }, [since]);
  return since === null ? 0 : Math.max(0, Math.round((now - since) / 1000));
}

function useZkPicked(): boolean {
  return useAssistantStore((s) => s.runtime === "cloud" && s.cloudModel === "near");
}

/** What the line says, or null for nothing to show. Exported for tests. */
export function statusText(phase: string, renewing: boolean, seconds: number): { text: string; busy: boolean } {
  if (phase === "opening") return { text: `${renewing ? "Refreshing the private connection" : "Connecting privately to NEAR AI"}… ${seconds} s (usually under a minute)`, busy: true };
  if (renewing) return { text: "Refreshing the private connection before its 15-minute limit…", busy: true };
  if (phase === "open") return { text: "Private AI ready", busy: false };
  if (phase === "failed") return { text: "Private AI couldn't connect: it tries again with your next message", busy: false };
  return { text: "Private AI connects when you start typing", busy: false };
}

export function ConnectionStatus() {
  const picked = useZkPicked();
  const { phase, since, renewing } = useLlmConnectionStore();
  const seconds = useSecondsSince(phase === "opening" ? since : null);
  if (!picked) return null;
  const { text, busy } = statusText(phase, renewing, seconds);
  return (
    <div className={styles.status} role="status" aria-live="polite">
      <span className={`${styles.dot} ${phase === "open" ? styles.ready : busy ? styles.busy : styles.idle}`} aria-hidden="true" />
      <span>{text}</span>
      {phase === "opening" && (
        <span className={styles.track} aria-hidden="true">
          <span className={styles.fill} style={{ width: `${Math.min(95, Math.round((seconds / TYPICAL_SETUP_S) * 100))}%` }} />
        </span>
      )}
    </div>
  );
}

export function ConnectionWait() {
  const picked = useZkPicked();
  const { phase, since, renewing } = useLlmConnectionStore();
  const seconds = useSecondsSince(phase === "opening" ? since : null);
  if (!picked || (phase !== "opening" && !renewing)) return null;
  return (
    <span className={styles.wait} aria-live="polite">
      Waiting for the private connection ({seconds} s, usually under a minute). Your message goes out as soon as it is ready.
    </span>
  );
}
