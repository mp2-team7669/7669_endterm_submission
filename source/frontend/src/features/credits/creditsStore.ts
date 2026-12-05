import { isTauri } from "@tauri-apps/api/core";
import { create } from "zustand";
import type { ZkStatus } from "@/features/settings/components/ZkapiSection";
import { call, getLlmStatus } from "@/lib/backend";
import { balanceState, type BalanceState } from "./balanceState";
import { CREDITS_PER_ETH } from "./tiers";

const gweiToCredits = (gwei: string | undefined): number => {
  const n = Number(gwei ?? "0");
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round((n / 1e9) * CREDITS_PER_ETH);
};

interface CreditsState {
  bought: number;
  used: number;
  /** Where the AI balance stands (no balance, waiting for a settlement, being withdrawn…): the chip and the chat say it. */
  state: BalanceState;
  loading: boolean;
  /** The top-up dialog is open; `eth` set opens it on the PIN for that amount (a tier or a custom amount on the page). */
  topUp: { eth: string | null } | null;
  openTopUp: (eth?: string) => void;
  closeModal: () => void;
  refresh: () => Promise<void>;
  addCredits: (amount: number) => void;
}

export const useCreditsStore = create<CreditsState>((set) => ({
  bought: isTauri() ? 0 : 2000,
  used: isTauri() ? 0 : 760,
  state: isTauri() ? { kind: "none" } : { kind: "ok", low: false },
  loading: false,
  topUp: null,
  openTopUp: (eth) => set({ topUp: { eth: eth ?? null } }),
  closeModal: () => set({ topUp: null }),
  refresh: async () => {
    if (!isTauri()) return;
    set({ loading: true });
    try {
      const [s, llm] = await Promise.all([call<ZkStatus | null>("zkapi.status"), getLlmStatus().catch(() => null)]);
      const state = balanceState(s, llm?.node.hold);
      if (!s?.note) {
        set({ bought: 0, used: 0, state, loading: false });
        return;
      }
      const total = gweiToCredits(s.note.depositGwei);
      const remaining = gweiToCredits(s.note.balanceGwei);
      set({
        bought: total,
        used: Math.max(0, total - remaining),
        state,
        loading: false,
      });
    } catch {
      set({ loading: false });
    }
  },
  addCredits: (amount) =>
    set((s) => ({
      bought: s.bought + Math.max(0, Math.round(amount)),
    })),
}));
