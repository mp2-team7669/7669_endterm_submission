/**
 * PnL for one account (desktop app): its saved history, its live balances and the prices, put
 * through @paws/core/portfolio. Everything is computed here; the only requests are the ETH price
 * charts the Markets screen already uses, which are the same for everyone and say nothing about the
 * account (a price per transaction time would reveal those times).
 *
 * History is re-read when the account or its balances change (a balance only changes when a
 * transaction lands), not on every block.
 */
import { useEffect, useMemo, useState } from "react";
import { loadPnlInputs, pnlFrom, type PnlInputs, type PnlResult } from "@paws/core/portfolio";
import { createTauriPlatform } from "@paws/core/platform/tauri";
import { SEPOLIA } from "@/features/history";
import { walletApi, type TokenHolding } from "@/features/wallet";
import { priceOf, useMarketStore } from "@/store/marketStore";

export type PnlState = { status: "off" | "loading" } | { status: "error"; message: string } | { status: "ready"; result: PnlResult };

interface Loaded extends PnlInputs {
  address: string;
}

export function usePnl(address: string | undefined, holdings: readonly TokenHolding[], enabled: boolean): PnlState {
  const live = useMarketStore((s) => s.live);
  const overview = useMarketStore((s) => s.overview);
  const [loaded, setLoaded] = useState<Loaded | { address: string; error: string } | null>(null);
  const balancesKey = holdings.map((t) => `${t.symbol}:${t.balanceText ?? t.balance}`).join(",");

  useEffect(() => {
    if (!enabled || !address || !walletApi.hasBackend()) return;
    let stale = false;
    (async () => {
      // The same loader the chat uses (@paws/core/portfolio load.ts).
      const inputs = await loadPnlInputs(createTauriPlatform(), SEPOLIA, address);
      if (!stale) setLoaded({ address, ...inputs });
    })().catch((e: unknown) => !stale && setLoaded({ address, error: walletApi.errorMessage(e) }));
    return () => {
      stale = true;
    };
    // balancesKey: re-read after a transaction lands
  }, [enabled, address, balancesKey]);

  return useMemo<PnlState>(() => {
    if (!enabled || !address || !walletApi.hasBackend()) return { status: "off" };
    // Another account's numbers never show while this one loads.
    if (!loaded || loaded.address !== address) return { status: "loading" };
    if ("error" in loaded) return { status: "error", message: loaded.error };
    const balances = Object.fromEntries(holdings.map((t) => [t.symbol, t.balance]));
    const result = pnlFrom(loaded, balances, (s) => priceOf({ live, overview }, s));
    return { status: "ready", result };
  }, [enabled, address, loaded, holdings, live, overview]);
}
