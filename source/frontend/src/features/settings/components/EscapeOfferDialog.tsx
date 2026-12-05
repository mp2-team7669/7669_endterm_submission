// @pipeline zkapi-payment
import { useEffect, useState } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { Modal } from "@/components/Modal";
import { PinApproval } from "@/features/actions";
import { useCurrentAccount } from "@/features/wallet";
import { call } from "@/lib/backend";
import { type EscapeReason, listenToEscapeOffers, payoutDelayMs, useEscapeOfferStore } from "../escapeOffer";
import { useZkJobStore } from "../zkJob";
import { ESCAPE_LINES, PAYOUT_LINES, type ZkStatus } from "./ZkapiSection";
import styles from "@/components/LlmFallbackDialog.module.css";

const WHY: Record<EscapeReason, string> = {
  withheld: "The AI service's last balance didn't match what PAWS saw, so PAWS stopped using your AI balance.",
  operator_unreachable: "PAWS hasn't been able to reach the AI service for over 10 minutes.",
  settlement_overdue:
    "The AI service still hasn't settled your last conversation's charge, long after its deadline (often after PAWS closed mid-conversation), so your AI balance can't pay for answers.",
  withdraw_refused: "The AI service refused to sign off your Withdraw.",
};

const RETRY_MS = 60_000;

/** Reminds the user once the escape can be paid out: at the deadline while the app is open, or on start if it passed. */
function usePayoutReminder(wallet: string | undefined): void {
  const changed = useEscapeOfferStore((s) => s.changed);
  useEffect(() => {
    if (!isTauri() || !wallet) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let live = true;
    const status = () => call<ZkStatus>("zkapi.status"); // past the deadline, Rust also sends the native notification
    const check = () =>
      status()
        .then((s) => {
          const wait = payoutDelayMs(s.escape, Date.now());
          if (!live || wait === null) return;
          timer = setTimeout(() => {
            void status().catch(() => undefined);
            useEscapeOfferStore.getState().remindPayout();
          }, wait);
        })
        // Not readable now (local data still locked, the sidecar starting): try again in a minute.
        .catch(() => {
          if (live) timer = setTimeout(check, RETRY_MS);
        });
    void check();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [changed, wallet]);
}

/**
 * The escape's two questions, app-wide: whether to leave the vault without the operator (on evidence against it), and,
 * an hour later, whether to pay the escape out. Each is signed in Rust only after the PIN.
 */
export function EscapeOfferDialog() {
  const { reason, payoutDue, dismissOffer, dismissPayout } = useEscapeOfferStore();
  const { isMock, currentWallet } = useCurrentAccount();
  // The action the PIN signs, fixed when the PIN screen opens: a question arriving meanwhile can't change it.
  const [pin, setPin] = useState<"escape" | "payout" | null>(null);
  const wallet = isMock ? undefined : currentWallet?.id;
  useEffect(listenToEscapeOffers, []);
  usePayoutReminder(wallet);

  // One question at a time: the escape offer first, the payout reminder once it is answered.
  const shown = pin ?? (reason !== null ? "escape" : payoutDue ? "payout" : null);

  async function approve(entered: string, onStep: (s: string) => void) {
    if (!wallet || !pin) return;
    onStep("Checking your PIN…");
    await useZkJobStore.getState().start(pin === "payout" ? "finishEscape" : "escape", wallet, entered);
    if (pin === "payout") dismissPayout();
    else dismissOffer();
    setPin(null);
  }

  /** Closes only the question on screen; the other one, if any, comes next. */
  function close() {
    if (shown === "payout") dismissPayout();
    else dismissOffer();
    setPin(null);
  }

  const noWallet = !wallet && <p className={styles.text}>Open the wallet that holds the AI balance to continue.</p>;

  return (
    <>
      <Modal open={shown === "escape" && !pin} onClose={close} title="Withdraw without the AI service?" description="Your AI balance may be at risk.">
        {reason && <p className={styles.text}>{WHY[reason]}</p>}
        <p className={styles.text}>
          This takes your AI balance back without the AI service&apos;s help. It can&apos;t be undone: the balance stops paying for AI,
          and the money reaches this wallet&apos;s main account after a 1-hour wait. If the service is only briefly down, waiting costs
          nothing.
        </p>
        {noWallet}
        <div className={styles.actions}>
          <button type="button" className={styles.secondary} onClick={close} autoFocus>
            Not now
          </button>
          <button type="button" className={styles.primary} onClick={() => setPin("escape")} disabled={!wallet}>
            Withdraw without the AI service
          </button>
        </div>
      </Modal>
      <Modal open={shown === "payout" && !pin} onClose={close} title="Ready to pay out" description="The 1-hour wait is over.">
        <p className={styles.text}>
          Your withdrawal without the AI service can now be paid to this wallet&apos;s main account. It needs one more transaction, signed with your
          PIN. Until then the money stays in the vault; you can also pay it out later from AI agents and payments.
        </p>
        {noWallet}
        <div className={styles.actions}>
          <button type="button" className={styles.secondary} onClick={close}>
            Later
          </button>
          <button type="button" className={styles.primary} onClick={() => setPin("payout")} disabled={!wallet} autoFocus>
            Pay out
          </button>
        </div>
      </Modal>
      <PinApproval size="md" open={pin !== null} lines={pin === "payout" ? PAYOUT_LINES : ESCAPE_LINES} onApprove={approve} onCancel={close} />
    </>
  );
}
