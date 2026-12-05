import { useMemo } from "react";
import { useWalletUiStore, walletOf } from "@/store/walletUiStore";
import { ethLabel, useHoldingsStore, useLoadHoldings } from "./holdings";
import type { MockWallet } from "./mockData";

/**
 * Every wallet on this computer (from walletUiStore) and the selected account. With no real wallets
 * (browser preview) the store holds the prototype's mock wallets.
 *
 * Real wallets: each known account's balances are loaded from the backend (holdings.ts), and its
 * ETH balance is attached as `balanceLabel` for the account dropdown and Accounts & Wallets.
 */
export function useCurrentAccount() {
  const isReal = useWalletUiStore((s) => s.isReal);
  const listed = useWalletUiStore((s) => s.wallets);
  const selectedAddress = useWalletUiStore((s) => s.selectedAddress);
  const byAddress = useHoldingsStore((s) => s.byAddress);

  const addresses = useMemo(() => listed.flatMap((w) => w.accounts.map((a) => a.address)), [listed]);
  useLoadHoldings(addresses, isReal);

  const wallets: MockWallet[] = useMemo(
    () =>
      isReal
        ? listed.map((w) => ({
            ...w,
            accounts: w.accounts.map((a) => {
              const entry = byAddress[a.address.toLowerCase()];
              return entry ? { ...a, balanceLabel: ethLabel(entry) } : a;
            }),
          }))
        : listed,
    [isReal, listed, byAddress],
  );

  const allAccounts = wallets.flatMap((w) => w.accounts);
  const account = allAccounts.find((a) => a.address === selectedAddress) ?? allAccounts[0];
  const currentWallet = walletOf(wallets, account?.address ?? null);

  return { isMock: !isReal, wallets, allAccounts, account, currentWallet };
}
