import { useEffect } from "react";
import { Icon } from "@/components/Icon";
import { Popover } from "@/components/Popover";
import { openSettingsSection, useSectionRequestStore } from "@/features/settings/sectionRequest";
import { useZkJobStore } from "@/features/settings/zkJob";
import { useAssistantStore } from "@/store/assistantStore";
import { balanceLine, type BalanceState } from "./balanceState";
import { useCreditsStore } from "./creditsStore";
import styles from "./CreditsChip.module.css";

/** The chip's words: "x Credits", or what the balance needs when that matters more (no funds, paused, withdrawing). */
function chipText(b: BalanceState, remaining: number): string {
  const credits = `${remaining.toLocaleString("en-US")} Credits`;
  switch (b.kind) {
    case "none":
      return "Add funds";
    case "adding":
      return "Adding funds…";
    case "withdrawing":
      return "Withdrawing";
    case "withheld":
      return "Balance paused";
    case "settling":
    case "ok":
    case "unreachable":
      return credits;
  }
}

export function CreditsChip() {
  const runtime = useAssistantStore((s) => s.runtime);
  const replies = useSectionRequestStore((s) => s.replies);
  const { bought, used, state, openTopUp, refresh } = useCreditsStore();
  // Top up / Withdraw running in the background (zkJob.ts): the chip says so, and reloads when it ends.
  const job = useZkJobStore((s) => s.running);

  useEffect(() => {
    void refresh();
  }, [refresh, replies, job]);

  useEffect(() => {
    const onFocus = () => void refresh();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [refresh]);
  const remaining = Math.max(0, bought - used);
  const pct = bought > 0 ? Math.min(100, Math.round((remaining / bought) * 100)) : 0;
  const isLocal = runtime === "local";
  // The settling note ("The AI service is finishing the charge…") is left out of the panel (design 2.5).
  const line = isLocal || state.kind === "settling" ? null : balanceLine(state);
  const attention = !isLocal && line !== null && state.kind !== "adding";

  return (
    <Popover
      placement="top-end"
      triggerClassName={attention ? `${styles.chip} ${styles.attention}` : styles.chip}
      triggerLabel="AI credits"
      trigger={
        <>
          <span className={styles.bolt} aria-hidden="true">⚡</span>
          {isLocal
            ? "Local · free"
            : job === "deposit"
              ? "Adding funds…"
              : job === "close"
                ? "Withdrawing…"
                : job === "escape"
                  ? "Terminating…"
                  : job === "finishEscape"
                    ? "Paying out…"
                    : chipText(state, remaining)}
          <Icon name="chevronDown" size={14} />
        </>
      }
    >
      {(close) => (
        <div className={styles.popoverBody}>
          <div className={styles.popHeader}>
            <span className={styles.popTitle}>AI credits</span>
            <button type="button" className={styles.closeBtn} onClick={close} aria-label="Close AI credits">
              <Icon name="close" size={16} />
            </button>
          </div>

          {isLocal ? (
            <>
              <div className={styles.bigCount}>Local model · free</div>
              <div className={styles.sub}>
                You’re using a local model. It runs on your device, so no credits are used.
              </div>
            </>
          ) : (
            <>
              <div className={styles.bigCount}>{remaining.toLocaleString("en-US")} credits left</div>
              <div className={styles.progressTrack} aria-hidden="true">
                <div className={styles.progressFill} style={{ width: `${pct}%` }} />
              </div>
              <div className={styles.sub}>
                You bought {bought.toLocaleString("en-US")} credits and have used {used.toLocaleString("en-US")} so far.
              </div>
              {line && <div className={styles.stateLine} role="status">{line}</div>}
            </>
          )}

          <div className={styles.actions}>
            <button
              type="button"
              className={styles.primaryBtn}
              onClick={() => {
                close();
                openTopUp();
              }}
            >
              Top up
            </button>
            <button
              type="button"
              className={styles.secondaryBtn}
              onClick={() => {
                close();
                openSettingsSection("zkapi");
              }}
            >
              Manage credits
            </button>
          </div>
        </div>
      )}
    </Popover>
  );
}
