/**
 * The Markets screens' data. Desktop app: Coinbase's overview (backend/src/market/coinbase.ts) with
 * the live ETH price on top, merged into each token's static info. Browser preview: the sample data.
 */
import { useEffect, useMemo, useState } from "react";
import type { MarketRow } from "@paws/core/market";
import { walletApi } from "@/features/wallet";
import { priceOf, useMarketStore } from "@/store/marketStore";
import { getHistory } from "./api";
import { marketTokens, priceHistory, type ChartRange, type MarketToken, type PricePoint } from "./mockData";

const YEAR_MS = 365.25 * 86_400_000;

function fromRow(info: MarketToken, row: MarketRow, priceUsd: number, now: number): MarketToken {
  return {
    ...info,
    priceUsd,
    change: { "1h": null, ...row.change },
    volume24hUsd: row.volume24hUsd,
    marketCapUsd: row.marketCapUsd,
    fdvUsd: row.fdvUsd,
    source: row.source,
    ageYears: Math.floor((now - Date.parse(row.launched)) / YEAR_MS),
  };
}

export type MarketTokens = { status: "ready"; tokens: MarketToken[] } | { status: "loading" } | { status: "error"; message: string };

export function useMarketTokens(): MarketTokens {
  const live = useMarketStore((s) => s.live);
  const overview = useMarketStore((s) => s.overview);
  const error = useMarketStore((s) => s.error);
  useEffect(() => useMarketStore.getState().start(), []);

  return useMemo((): MarketTokens => {
    if (!walletApi.hasBackend()) return { status: "ready", tokens: marketTokens };
    if (!overview) return error ? { status: "error", message: error } : { status: "loading" };
    const now = Date.now();
    const tokens = marketTokens.flatMap((info) => {
      const row = overview.rows.find((r) => r.symbol === info.symbol);
      return row ? [fromRow(info, row, priceOf({ live, overview }, info.symbol) ?? row.priceUsd, now)] : [];
    });
    return { status: "ready", tokens };
  }, [live, overview, error]);
}

export type TokenHistory = { status: "ready"; points: PricePoint[] } | { status: "loading" } | { status: "error"; message: string } | { status: "pegged" };

/** The token's price chart for `range`: Coinbase candles, none for a pegged stablecoin, or sample. */
export function useTokenHistory(token: MarketToken, range: ChartRange): TokenHistory {
  const { symbol, source } = token;
  const preferredSource = useMarketStore((s) => s.preferredSource);
  const key = `${symbol}:${range}:${preferredSource}`;
  const [fetched, setFetched] = useState<{ key: string; result: TokenHistory } | null>(null);

  useEffect(() => {
    if (source !== "coinbase" && source !== "bybit" && source !== "binance") return;
    let current = true;
    getHistory(symbol, range, preferredSource)
      .then((h): TokenHistory => ({ status: "ready", points: h.points.map(([t, price]) => ({ t, price })) }))
      .catch((e: unknown): TokenHistory => ({ status: "error", message: walletApi.errorMessage(e) }))
      .then((result) => current && setFetched({ key, result }));
    return () => {
      current = false;
    };
  }, [symbol, source, range, preferredSource, key]);

  const sample = useMemo(() => (source === "sample" ? priceHistory(token, range) : null), [source, token, range]);
  if (sample) return { status: "ready", points: sample };
  if (source === "peg") return { status: "pegged" };
  return fetched?.key === key ? fetched.result : { status: "loading" };
}
