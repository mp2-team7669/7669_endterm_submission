// @pipeline zkapi-payment
/**
 * AI agents and payments → "Credits left": the AI balance (a zkAPI note) that pays the PAWS AI service, one proof per
 * connection (ZKRoutstr protocol v1), shown in credits (features/credits/tiers.ts). The app only shows the balance and
 * asks for the PIN: Rust builds every vault transaction, checks it (signing/vault_check.rs) and signs it
 * (commands/zkapi.rs); the note never reaches the webview. Top up opens the credits dialog (zkapi.deposit); Withdraw
 * unused is zkapi.close; Terminate node is the escape (zkapi.escape, then zkapi.finishEscape after the 1-hour wait).
 * The words on screen are "credits", "AI balance" and "the AI service"; never "note", "proof" or "gwei" ("node" only in
 * the design's "Terminate node" and its help text).
 */
import { useCallback, useEffect, useState } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { Popover } from "@/components/Popover";
import { PinApproval } from "@/features/actions";
import { CREDITS_PER_ETH, useCreditsStore, useUsd } from "@/features/credits";
import { useCurrentAccount } from "@/features/wallet";
import { call } from "@/lib/backend";
import { useEscapeOfferStore } from "../escapeOffer";
import { useSectionRequestStore } from "../sectionRequest";
import { useZkJobStore } from "../zkJob";
import styles from "./ZkapiSection.module.css";

export interface ZkStatus {
  note: { noteId: number; balanceGwei: string; depositGwei: string } | null;
  depositPending: { amountGwei: string; tx: string | null } | null;
  connectionPending: boolean;
  withheld: string | null;
  escape: { noteId: number; challengeDeadline: number; tx: string } | null;
}

type Action = "deposit" | "close" | "escape" | "finishEscape";

/** What a withdrawal without the AI service does; also shown by the escape offer (EscapeOfferDialog). */
export const ESCAPE_LINES = [
  "Withdraw your AI balance without the AI service's help.",
  "It works even if the service is gone, and it can't be undone.",
  "A conversation still being charged loses its budget.",
  "Payable to this wallet's main account after a 1-hour wait.",
];

/** Paying that withdrawal out after the wait; also shown by the payout reminder (EscapeOfferDialog). */
export const PAYOUT_LINES = [
  "Pay out the withdrawal to this wallet's main account.",
  "Anyone may pay it out, to that same account: if the AI service already has, PAWS signs nothing and only clears it.",
];

/** The PIN screen's lines for each action this block signs (Top up has its own dialog, CreditsModals). */
const ACTION: Record<Exclude<Action, "deposit">, string[]> = {
  close: [
    "Withdraw your AI balance with the AI service's sign-off.",
    "A conversation still open ends first, and its charge is settled.",
    "It goes back to this wallet's main account at once.",
  ],
  escape: ESCAPE_LINES,
  finishEscape: PAYOUT_LINES,
};

/** Which actions the AI balance allows now: never a Withdraw while the balance is withheld (a conversation still being
 *  charged is settled first, by the close itself: commands/zkapi.rs). */
export function availableActions(s: ZkStatus | null, realWallet: boolean, nowS: number): Action[] {
  if (!s || !realWallet) return [];
  const all: [Action, boolean][] = [
    ["deposit", !s.note && !s.escape],
    ["close", Boolean(s.note) && !s.withheld && !s.escape],
    ["escape", Boolean(s.note) && !s.escape],
    ["finishEscape", Boolean(s.escape) && nowS >= (s.escape?.challengeDeadline ?? Infinity)],
  ];
  return all.filter(([, ok]) => ok).map(([a]) => a);
}

/** Below this the balance may not cover the next conversation: 100,000 gwei = 0.0001 ETH. */
export const LOW_BALANCE_GWEI = 100_000;

/** The balance is nearly used up: ask the user to withdraw and add funds again. */
export function isAlmostEmpty(s: ZkStatus | null): boolean {
  return Boolean(s?.note) && !s?.escape && Number(s?.note?.balanceGwei) < LOW_BALANCE_GWEI;
}

/** Why Withdraw is greyed out, when it is (the button stays visible with this reason beside it); null when it is not. */
export function withdrawBlockedReason(s: ZkStatus | null): string | null {
  if (!s?.note || s.escape) return null;
  if (s.withheld) return "The AI service's last balance didn't match what PAWS saw. Use “Terminate node” instead.";
  return null;
}

/** A plain sentence for a failure, with what to do next. The technical text stays out of the screen. */
export function plainZkError(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e);
  // Rust's own refusals of a Withdraw already say what to do (commands/zkapi.rs close): shown as they are.
  if (/Terminate/.test(raw)) return raw;
  const m = raw.toLowerCase();
  if (/pin/.test(m) && /(wrong|didn't|incorrect|invalid)/.test(m)) return "That PIN didn't work. Try again.";
  if (/paused/.test(m)) return "Signing is paused. Resume it in Settings, then try again.";
  if (/already has a zkapi note/.test(m)) return "You already have an AI balance: withdraw it first, then top up.";
  if (/insufficient|not enough|exceeds balance/.test(m)) return "There isn't enough ETH in this wallet for that. Add some and try again.";
  if (/timed out|timeout|unreachable|network|\btor\b|connection|fetch|\brpc\b|offline/.test(m)) return "Couldn't reach the AI service or the network. Check your connection and try again in a minute.";
  if (/already|pending|in progress|still/.test(m)) return "Another step is still finishing. Wait a minute and try again.";
  return "That didn't go through, and nothing was lost. Try again in a moment.";
}

export function ZkapiSection() {
  const desktop = isTauri();
  const { isMock, currentWallet } = useCurrentAccount();
  const { bought, used, openTopUp } = useCreditsStore();
  const usd = useUsd();
  const [status, setStatus] = useState<ZkStatus | null>(null);
  const [error, setError] = useState("");
  const [pending, setPending] = useState<keyof typeof ACTION | null>(null);
  const [nowS, setNowS] = useState(() => Date.now() / 1000);
  const noteVersion = useEscapeOfferStore((x) => x.changed);
  const replies = useSectionRequestStore((x) => x.replies);
  const jobRunning = useZkJobStore((x) => x.running);

  const refresh = useCallback(() => {
    if (!desktop) return;
    setNowS(Date.now() / 1000);
    void useCreditsStore.getState().refresh(); // the credit numbers, the chip and Buy credits read the same status
    call<ZkStatus>("zkapi.status")
      .then((s) => {
        setStatus(s);
        setError("");
      })
      .catch((e: unknown) => setError(plainZkError(e)));
  }, [desktop]);
  // Reload when the page opens, after an action, and after each AI reply (a reply may charge the balance).
  useEffect(refresh, [refresh, noteVersion, replies]);
  // Reload when the user comes back to the window.
  useEffect(() => {
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [refresh]);
  // Reload when the withdrawal's 1-hour wait is up, so "Pay out" appears without a click.
  const deadline = status?.escape?.challengeDeadline;
  useEffect(() => {
    if (!deadline) return;
    const wait = deadline * 1000 - Date.now() + 1000;
    if (wait <= 0 || wait > 2 ** 31 - 1) return;
    const t = window.setTimeout(refresh, wait);
    return () => window.clearTimeout(t);
  }, [deadline, refresh]);

  async function approve(pin: string, onStep: (s: string) => void) {
    const wallet = currentWallet?.id;
    if (!pending || !wallet) return;
    // Withdraw, Terminate node, and Pay out all run in the background once the PIN is right (zkJob.ts, ZkJobNotice).
    onStep("Checking your PIN…");
    await useZkJobStore.getState().start(pending, wallet, pin);
    setPending(null);
  }

  const s = status;
  const real = !isMock && Boolean(currentWallet?.id);
  const offered = availableActions(s, real, nowS);
  const blocked = real ? withdrawBlockedReason(s) : null;
  const remaining = Math.max(0, bought - used);
  const unusedEth = s?.note ? Number(s.note.balanceGwei) / 1e9 : remaining / CREDITS_PER_ETH;
  const dollars = usd(unusedEth);
  // Outside the app the numbers are the demo's and Top up only adds demo credits (CreditsModals).
  const canTopUp = (!desktop || offered.includes("deposit")) && jobRunning === null;

  return (
    <section className={styles.card} aria-labelledby="credits-left-title">
      <div className={styles.top}>
        <div className={styles.labels}>
          <h2 id="credits-left-title" className={styles.label}>
            Credits left
          </h2>
          <p className={styles.big}>{remaining.toLocaleString("en-US")}</p>
          <p className={styles.help}>
            You bought {bought.toLocaleString("en-US")} credits and have used {used.toLocaleString("en-US")}. About {unusedEth.toFixed(4)} ETH
            {dollars && ` (${dollars})`} is unused.
          </p>
        </div>
        <div className={styles.actions}>
          <button
            type="button"
            className={styles.button}
            disabled={!canTopUp}
            title={!canTopUp && s?.note ? "Withdraw your current AI balance first: PAWS keeps one balance at a time." : undefined}
            onClick={() => openTopUp()}
          >
            Top up
          </button>
          <button type="button" className={styles.button} disabled={!offered.includes("close") || jobRunning !== null} title={blocked ?? undefined} onClick={() => setPending("close")}>
            Withdraw unused
          </button>
          <button type="button" className={`${styles.button} ${styles.danger}`} disabled={!offered.includes("escape") || jobRunning !== null} onClick={() => setPending("escape")}>
            Terminate node
          </button>
          {offered.includes("finishEscape") && (
            <button type="button" className={styles.button} disabled={jobRunning !== null} onClick={() => setPending("finishEscape")}>
              Pay out
            </button>
          )}
          <Popover trigger="?" triggerClassName={styles.helpButton} triggerLabel="When should I terminate?" placement="bottom-end" panelClassName={styles.popover}>
            {() => (
              <>
                <h3 className={styles.popoverTitle}>When should I terminate?</h3>
                <p className={styles.popoverText}>Terminate the NEAR AI zkAPI node if it:</p>
                <ul className={styles.popoverList}>
                  <li>charges you more than your messages cost</li>
                  <li>won’t let you withdraw all your credits</li>
                </ul>
                <p className={styles.popoverText}>
                  You can also terminate any time you like. The node is paused and gets 1 hour to prove it’s honest. Then you enter your PIN again and
                  get your credits back as ETH.
                </p>
              </>
            )}
          </Popover>
        </div>
      </div>
      {!desktop && <p className={styles.notice}>Open the PAWS app to manage your AI balance.</p>}
      {desktop && isMock && <p className={styles.notice}>Open a real wallet to add funds.</p>}
      {error && (
        <p className={styles.error} role="alert">
          {error}
        </p>
      )}
      {s?.depositPending && !s.note && (
        <p className={styles.notice} role="status">
          Waiting for your funds to arrive…
        </p>
      )}
      {isAlmostEmpty(s) && (
        <p className={styles.notice} role="status">
          Almost empty: withdraw and add funds again.
        </p>
      )}
      {s?.withheld && (
        <p className={styles.error} role="alert">
          The AI service&apos;s last balance didn&apos;t match what PAWS saw, so PAWS stopped using your balance. Terminate the node to get it back.
        </p>
      )}
      {s?.escape && (
        <p className={styles.notice} role="status">
          Terminating: your credits can be paid out as ETH after {new Date(s.escape.challengeDeadline * 1000).toLocaleString()}.
        </p>
      )}
      {blocked && (
        <p className={styles.notice} role="status">
          Withdraw is off for now: {blocked}
        </p>
      )}
      <PinApproval size="md" open={pending !== null} lines={pending ? ACTION[pending] : []} onApprove={approve} onCancel={() => setPending(null)} />
    </section>
  );
}
