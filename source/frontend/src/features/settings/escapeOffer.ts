// @pipeline zkapi-payment
import { create } from "zustand";
import { onBackendEvent } from "@/lib/backendEvents";

/**
 * The escape offer: the sidecar sends `backend://zkapi-escape-offer` when the operator looks cheating or gone
 * (backend/src/llm/zkapiEscape.ts), and the Settings panel offers one itself when the operator refuses a Withdraw.
 * Nothing starts without the user: the dialog asks, and the escape is signed only after the PIN (commands/zkapi.rs).
 * After the challenge period the same dialog reminds the user to pay the escape out (`payoutDue`, again with the PIN).
 */
export type EscapeReason = "withheld" | "operator_unreachable" | "settlement_overdue" | "withdraw_refused";

const REASONS: readonly string[] = ["withheld", "operator_unreachable", "settlement_overdue", "withdraw_refused"] satisfies EscapeReason[];

interface EscapeOfferState {
  reason: EscapeReason | null;
  /** The escape's challenge period is over: remind the user to pay it out. */
  payoutDue: boolean;
  /** Bumped whenever the note changes (an escape started, a payout, any Settings action): views reload it. */
  changed: number;
  offer: (reason: EscapeReason) => void;
  remindPayout: () => void;
  dismissOffer: () => void;
  dismissPayout: () => void;
  noteChanged: () => void;
}

export const useEscapeOfferStore = create<EscapeOfferState>()((set) => ({
  reason: null,
  payoutDue: false,
  changed: 0,
  offer: (reason) => set({ reason }),
  remindPayout: () => set({ payoutDue: true }),
  dismissOffer: () => set({ reason: null }),
  dismissPayout: () => set({ payoutDue: false }),
  noteChanged: () => set((s) => ({ reason: null, payoutDue: false, changed: s.changed + 1 })),
}));

/** A minute past the challenge deadline: the local clock may run ahead of the chain's, and Rust checks chain time. */
export const PAYOUT_MARGIN_MS = 60_000;

/** How long until the escape can be paid out, or null with no escape under way. */
export function payoutDelayMs(escape: { challengeDeadline: number } | null | undefined, nowMs: number): number | null {
  return escape ? Math.max(0, escape.challengeDeadline * 1000 + PAYOUT_MARGIN_MS - nowMs) : null;
}

const isReason = (r: unknown): r is EscapeReason => typeof r === "string" && REASONS.includes(r);

let listening = false;

/** Starts listening once, for the app's lifetime (outside Tauri onBackendEvent does nothing); an unknown reason is ignored. */
export function listenToEscapeOffers(): void {
  if (listening) return;
  listening = true;
  onBackendEvent("zkapi-escape-offer", (data) => {
    const reason = typeof data === "object" && data !== null && "reason" in data ? data.reason : null;
    if (isReason(reason)) useEscapeOfferStore.getState().offer(reason);
  });
}
