import { useEffect, useRef } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { call, type WalletEntry, type WalletView } from "@/lib/backend";
import { useWalletUiStore } from "@/store/walletUiStore";

/**
 * Keeps the home screen's wallet list in step with the backend: every wallet on this computer
 * (wallet.list), with the accounts of each one the backend can still read without a PIN
 * (wallet.accounts). The others are listed by name; their accounts show after their PIN is entered.
 * Runs on mount and when the window regains focus. Names and addresses only; balances stay
 * placeholders. Does nothing in the browser preview (mock wallets).
 *
 * `onNothingOpen`: no wallet's accounts can be read (all need a PIN again), so the home screen has
 * no account to show; it sends the user to "Welcome back".
 */
export function useWalletList(onNothingOpen: () => void) {
  const sync = useWalletUiStore((s) => s.syncWallets);
  const nothingRef = useRef(onNothingOpen);
  nothingRef.current = onNothingOpen;

  useEffect(() => {
    if (!isTauri()) return;
    let active = true;

    async function refresh() {
      try {
        const list = await call<WalletEntry[]>("wallet.list");
        // wallet.accounts needs the wallet's PIN to have been entered recently; it fails otherwise.
        const views = await Promise.all(
          list.map((w) =>
            w.unlocked
              ? call<WalletView>("wallet.accounts", { name: w.name }).catch(
                  () => null,
                )
              : null,
          ),
        );
        if (!active) return;
        const opened = views
          .filter((v): v is WalletView => v !== null)
          .map((v) => ({ name: v.name, kind: v.kind, accounts: v.accounts, agent: v.agent }));
        if (opened.length === 0) return nothingRef.current();
        sync(
          list.map((w) => w.name),
          opened,
        );
      } catch (e) {
        console.warn("Could not refresh the wallet list", e); // keep showing what we have
      }
    }

    void refresh();
    window.addEventListener("focus", refresh);
    return () => {
      active = false;
      window.removeEventListener("focus", refresh);
    };
  }, [sync]);
}
