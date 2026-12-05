// @pipeline zkapi-payment
import { create } from "zustand";
import { walletApi } from "@/features/wallet";
import { call } from "@/lib/backend";
import { plainZkError } from "./components/ZkapiSection";
import { useEscapeOfferStore } from "./escapeOffer";

/**
 * Add funds, Withdraw, Terminate node, and Pay out run in the background: the PIN is checked first (wallet.unlock,
 * about a second), the PIN screen closes, and the vault transaction goes on while the user keeps using the app.
 * ZkJobNotice shows where it stands and how it ended. Rust still checks and signs everything (commands/zkapi.rs);
 * one step at a time.
 */
export type ZkJobKind = "deposit" | "close" | "escape" | "finishEscape";

interface ZkJobState {
  running: ZkJobKind | null;
  /** How the last one ended, until dismissed. */
  ended: { kind: ZkJobKind; ok: boolean; text: string } | null;
  /** Resolves once the PIN is right and the step has started; rejects (PIN, another step running) before anything is sent. */
  start: (kind: ZkJobKind, wallet: string, pin: string, extra?: Record<string, unknown>) => Promise<void>;
  dismiss: () => void;
}

const DONE: Record<ZkJobKind, string> = {
  deposit: "Funds added to your AI balance.",
  close: "Your AI balance was withdrawn to this wallet's main account.",
  escape: "Terminate node started. Your balance can be paid out in 1 hour.",
  finishEscape: "Your AI balance was paid out to this wallet's main account.",
};

export const useZkJobStore = create<ZkJobState>()((set, get) => ({
  running: null,
  ended: null,
  start: async (kind, wallet, pin, extra = {}) => {
    if (get().running) throw new Error("Another AI balance step is still running. Wait for it to finish.");
    try {
      await walletApi.unlockWallet(wallet, pin);
    } catch {
      throw new Error("That PIN didn't work. Try again.");
    }
    set({ running: kind, ended: null });
    const offers = useEscapeOfferStore.getState();
    void call(`zkapi.${kind}`, { wallet, pin, ...extra }).then(
      () => {
        offers.noteChanged(); // views reload the balance
        set({ running: null, ended: { kind, ok: true, text: DONE[kind] } });
      },
      (e: unknown) => {
        offers.noteChanged(); // first: it clears any open offer
        set({ running: null });
        // The AI service refused to sign off a Withdraw: offer Terminate instead of a dead end.
        if (kind === "close" && String(e instanceof Error ? e.message : e).includes("refused the clearance")) offers.offer("withdraw_refused");
        else set({ ended: { kind, ok: false, text: plainZkError(e) } });
      },
    );
  },
  dismiss: () => set({ ended: null }),
}));
