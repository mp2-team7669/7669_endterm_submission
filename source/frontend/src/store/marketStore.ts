import { create } from "zustand";
import type { MarketOverview, MarketSourcePreference, MarketSymbol } from "@paws/core/market";
import { getFxRates, getOverview, getPrices, parsePriceEvent } from "@/features/markets/api";
import { walletApi } from "@/features/wallet";
import { onBackendEvent } from "@/lib/backendEvents";

const OVERVIEW_REFRESH_MS = 60_000;
const PREVIEW_REFRESH_MS = 320;

interface MarketState {
  /** Live USD price per token from the price feed (ETH updates every few seconds); missing until known. */
  live: Partial<Record<MarketSymbol, number>>;
  /** Market data for the Markets screens (and the wallet's 24h change), refreshed each minute. */
  overview: MarketOverview | null;
  error: string | null;
  /** USD -> fiat rates (e.g. { USD: 1, INR: 84.5, EUR: 0.92 }). */
  fxRates: Record<string, number>;
  /** User-selected primary market source on the Markets page. */
  preferredSource: MarketSourcePreference;
  /** True while switching sources or manually refreshing market data. */
  refreshing: boolean;
  setPreferredSource: (source: MarketSourcePreference) => void;
  /** Loads USD -> `currency` rate if needed. */
  loadFx: (currency: string) => void;
  /** Starts the live prices and the overview refresh once (desktop app only). Safe to call often. */
  start: () => void;
}

let started = false;
let switchSeq = 0;

export const useMarketStore = create<MarketState>()((set, get) => {
  const applyPrices = (prices: { symbol: MarketSymbol; usd: string | null; stale: boolean }[]) =>
    set((s) => {
      const live = { ...s.live };
      for (const p of prices) {
        if (p.usd !== null && !p.stale) live[p.symbol] = Number(p.usd);
        else delete live[p.symbol];
      }
      return { live };
    });

  const refreshOverview = (source: MarketSourcePreference = get().preferredSource) =>
    getOverview(source)
      .then((overview) => set({ overview, error: null }))
      .catch((e: unknown) => set({ error: walletApi.errorMessage(e) }));

  return {
    live: {},
    overview: null,
    error: null,
    fxRates: { USD: 1 },
    preferredSource: "coinbase",
    refreshing: false,
    loadFx: (currency) => {
      const code = currency.trim().toUpperCase() || "USD";
      if (code === "USD") return;
      if (!walletApi.hasBackend()) {
        set((s) => ({ fxRates: { USD: 1, INR: 84, EUR: 0.92, ...s.fxRates } }));
        return;
      }
      void getFxRates(code)
        .then((res) => set((s) => ({ fxRates: { ...s.fxRates, ...res.rates } })))
        .catch(() => {
          setTimeout(() => {
            void getFxRates(code)
              .then((res) => set((s) => ({ fxRates: { ...s.fxRates, ...res.rates } })))
              .catch(() => {});
          }, 3_000);
        });
    },
    setPreferredSource: (source) => {
      const seq = ++switchSeq;
      set({ preferredSource: source, refreshing: true, error: null });
      if (!walletApi.hasBackend()) {
        setTimeout(() => {
          if (seq === switchSeq) set({ refreshing: false });
        }, PREVIEW_REFRESH_MS);
        return;
      }
      void refreshOverview(source).finally(() => {
        if (seq === switchSeq) set({ refreshing: false });
      });
    },
    start: () => {
      if (started || !walletApi.hasBackend()) return;
      started = true;
      getPrices()
        .then((s) => applyPrices(s.prices))
        .catch((e: unknown) => set({ error: walletApi.errorMessage(e) }));
      onBackendEvent("price", (data) => {
        const s = parsePriceEvent(data);
        if (s) applyPrices(s.prices);
      });
      void refreshOverview();
      setInterval(() => void refreshOverview(), OVERVIEW_REFRESH_MS);
    },
  };
});

/** USD price per token: the live feed first, then the overview (USDT, and the pegged stablecoins). */
export function priceOf(state: Pick<MarketState, "live" | "overview">, symbol: string): number | null {
  const live = Object.entries(state.live).find(([s]) => s === symbol)?.[1];
  return live ?? state.overview?.rows.find((r) => r.symbol === symbol)?.priceUsd ?? null;
}

/** 24h % change per token from the overview; null for a pegged stablecoin or before it loads. */
export function change24hOf(state: Pick<MarketState, "overview">, symbol: string): number | null {
  return state.overview?.rows.find((r) => r.symbol === symbol)?.change["24h"] ?? null;
}
