/**
 * The wallet and account Mittens acts for: the ones selected in the app. Null with the demo
 * (mock) wallets, so the agent never prepares anything for an account that doesn't exist, and while
 * a wallet's accounts aren't open yet (the pipeline then uses the saved default account, or asks).
 * The wallet is identified the same way the Send / Swap screens do (pages/HomePage.tsx).
 */
import { useMemo } from "react";
import { useCurrentAccount } from "@/features/wallet";
import type { AgentContext } from "./api";

export function useAgentContext(): AgentContext | null {
  const { isMock, account, currentWallet } = useCurrentAccount();
  const wallet = currentWallet && !currentWallet.accountsHidden ? (currentWallet.id ?? currentWallet.name) : null;
  const from = account?.address ?? null;
  return useMemo(() => (!isMock && wallet && from && /^0x[0-9a-fA-F]{40}$/.test(from) ? { wallet, from } : null), [isMock, wallet, from]);
}
