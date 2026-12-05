import { create } from "zustand";
import { ExpiredError, watchTx } from "@/features/actions";
import { walletApi } from "@/features/wallet";
import type { SendPreview } from "@/lib/backend";
import { fundAndShareGift, recoverGifts } from "./api";

/**
 * First-time gift account recovery (`recheck`) and gift funding (`fund`) run in the background:
 * the PIN is checked first (`walletApi.unlockWallet`), the Gift modal closes, and the user can
 * keep using PAWS while `GiftJobNotice` shows progress and the final outcome in the bottom-right corner.
 */
export type GiftJobKind = "recheck" | "fund";

interface GiftJobState {
  running: GiftJobKind | null;
  ended: { kind: GiftJobKind; ok: boolean; text: string } | null;
  startRecheck: (opts: { walletId: string; pin: string; onSettled?: () => void }) => Promise<void>;
  startFund: (opts: {
    walletId: string;
    preview: Pick<SendPreview, "id" | "to" | "amount" | "expiresAt">;
    pin: string;
    reviewedDigest: string;
    protect: boolean;
    onSettled?: () => void;
  }) => Promise<void>;
  dismiss: () => void;
}

async function verifyPin(walletId: string, pin: string): Promise<void> {
  try {
    await walletApi.unlockWallet(walletId, pin);
  } catch {
    throw new Error("That PIN didn't work. Try again.");
  }
}

export const useGiftJobStore = create<GiftJobState>()((set, get) => ({
  running: null,
  ended: null,

  startRecheck: async ({ walletId, pin, onSettled }) => {
    if (get().running) throw new Error("Another gift step is still running. Wait for it to finish.");
    await verifyPin(walletId, pin);
    set({ running: "recheck", ended: null });
    void recoverGifts(walletId, pin).then(
      () => {
        onSettled?.();
        set({ running: null, ended: { kind: "recheck", ok: true, text: "Your one-time gift account is ready." } });
      },
      (e: unknown) => {
        set({ running: null, ended: { kind: "recheck", ok: false, text: walletApi.errorMessage(e) } });
      },
    );
  },

  startFund: async ({ walletId, preview, pin, reviewedDigest, protect, onSettled }) => {
    if (get().running) throw new Error("Another gift step is still running. Wait for it to finish.");
    if (preview.expiresAt < Date.now() + 3_000) throw new ExpiredError();
    await verifyPin(walletId, pin);
    set({ running: "fund", ended: null });
    void fundAndShareGift(walletId, preview, pin, () => {}, reviewedDigest, protect).then(
      (res) => {
        onSettled?.();
        if (res.outcome.state === "rejected") {
          set({
            running: null,
            ended: { kind: "fund", ok: false, text: res.outcome.detail ?? "The gift payment was rejected." },
          });
          return;
        }
        if (res.shareError) {
          set({ running: null, ended: { kind: "fund", ok: false, text: res.shareError } });
          return;
        }
        const text = res.shared?.protected
          ? "Gift link copied to clipboard (5-word code shown)."
          : "Gift link copied to clipboard.";
        set({ running: null, ended: { kind: "fund", ok: true, text } });
        if (res.outcome.state === "pending") {
          void watchTx(
            res.outcome,
            (state) => {
              if (state !== "pending") onSettled?.();
            },
            () => true,
          );
        }
      },
      (e: unknown) => {
        set({ running: null, ended: { kind: "fund", ok: false, text: walletApi.errorMessage(e) } });
      },
    );
  },

  dismiss: () => set({ ended: null }),
}));
