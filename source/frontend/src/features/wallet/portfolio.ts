import { create } from "zustand";
import { mockTokens, type TokenHolding } from "./mockData";

/** A change to one holding: `delta` is added to its balance. `token` creates the holding if it isn't held yet. */
export interface BalanceChange {
  token: TokenHolding;
  delta: number;
}

interface PortfolioState {
  tokens: TokenHolding[];
  apply: (changes: BalanceChange[]) => void;
}

/**
 * Mock holdings for the UI-only build. The Buy / Swap / Send flows change these balances so the
 * result shows up on the home screen. Nothing is sent anywhere; a reload resets it.
 */
export const usePortfolioStore = create<PortfolioState>()((set) => ({
  tokens: mockTokens,
  apply: (changes) =>
    set((s) => {
      const tokens = [...s.tokens];
      for (const { token, delta } of changes) {
        const i = tokens.findIndex((t) => t.id === token.id);
        const held = tokens[i];
        if (!held) tokens.push({ ...token, balance: Math.max(0, delta) });
        else tokens[i] = { ...held, balance: Math.max(0, held.balance + delta) };
      }
      return { tokens };
    }),
}));

export const valueUsd = (t: TokenHolding) => t.balance * t.priceUsd;

const usdFormat = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
export const formatUsd = (n: number) => usdFormat.format(n);

/** Token amounts: 2 decimals from 100 up, 4 from 1, 6 below 1; thousands separators. */
export function formatAmount(n: number): string {
  if (n === 0) return "0";
  const digits = Math.abs(n) >= 100 ? 2 : Math.abs(n) >= 1 ? 4 : 6;
  return n.toLocaleString("en-US", { maximumFractionDigits: digits });
}
