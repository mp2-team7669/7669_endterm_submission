/**
 * Market data the app shows on Markets and the token pages (bridge "market.overview" and
 * "market.history"), and the Coinbase responses it is built from. Browser-safe: the frontend
 * validates the bridge's replies with these too.
 */
import { z } from "zod";
import { PRICE_SYMBOLS } from "../prices/feed";

export const MarketSymbol = z.enum(PRICE_SYMBOLS);
export type MarketSymbol = z.infer<typeof MarketSymbol>;

export const MarketSourcePreference = z.enum(["coinbase", "bybit"]);
export type MarketSourcePreference = z.infer<typeof MarketSourcePreference>;

export const CHART_RANGES = ["1H", "1D", "1W", "1M", "1Y", "All"] as const;
export const ChartRange = z.enum(CHART_RANGES);
export type ChartRange = z.infer<typeof ChartRange>;

/** % change over a period; null when there's no market for it (a pegged stablecoin) or no data yet. */
const Pct = z.number().finite().nullable();

export const MarketRow = z.object({
  symbol: MarketSymbol,
  /** USD. A pegged stablecoin is 1. */
  priceUsd: z.number().positive(),
  change: z.object({ "24h": Pct, "7d": Pct, "30d": Pct, "6m": Pct, "1y": Pct }),
  /** 24h traded value in USD on Coinbase's own market (not global); null without a market (WETH, USDC, DAI). */
  volume24hUsd: z.number().nonnegative().nullable(),
  /** Not available from Coinbase: null until there's a source for them. */
  marketCapUsd: z.number().nonnegative().nullable(),
  fdvUsd: z.number().nonnegative().nullable(),
  /** When the token launched on Ethereum (YYYY-MM-DD). */
  launched: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  /** "coinbase" | "bybit" | "binance": live market data. "peg": no USD market, shown at $1. */
  source: z.enum(["coinbase", "bybit", "binance", "peg"]),
});
export type MarketRow = z.infer<typeof MarketRow>;

export const MarketOverview = z.object({ rows: z.array(MarketRow), asOf: z.number().int() });
export type MarketOverview = z.infer<typeof MarketOverview>;

/** [Unix ms, USD close], oldest first. Empty for a pegged stablecoin. */
export const MarketHistory = z.object({
  symbol: MarketSymbol,
  range: ChartRange,
  points: z.array(z.tuple([z.number().int(), z.number().positive()])),
  source: z.enum(["coinbase", "bybit", "binance", "peg"]),
});
export type MarketHistory = z.infer<typeof MarketHistory>;

// ---------------------------------------------------------------- Coinbase & Bybit (public REST)

const Decimal = z.string().regex(/^\d+(\.\d+)?$/).transform(Number);

/** GET /products/<id>/stats: the last 24 hours. `volume` is in the base currency (ETH, USDT). */
export const CoinbaseStats = z.object({ open: Decimal, last: Decimal, volume: Decimal });

/** GET /products/<id>/candles: [time (s), low, high, open, close, volume], newest first. */
export const CoinbaseCandles = z.array(z.tuple([z.number().int(), z.number(), z.number(), z.number(), z.number(), z.number()]));

/** GET /v5/market/tickers?category=spot: Bybit spot ticker item. */
export const BybitTickerItem = z.object({
  symbol: z.string(),
  lastPrice: Decimal,
  prevPrice24h: Decimal,
  volume24h: Decimal,
});
export const BybitTickersResponse = z.object({
  retCode: z.literal(0),
  result: z.object({ list: z.array(BybitTickerItem) }),
});

/** GET /v5/market/kline: [startTimeMs, open, high, low, close, volume, turnover], newest first. */
export const BybitKlineResponse = z.object({
  retCode: z.literal(0),
  result: z.object({
    list: z.array(z.tuple([z.string().regex(/^\d+$/).transform(Number), Decimal, Decimal, Decimal, Decimal]).rest(z.unknown())),
  }),
});

/** GET /api/v3/ticker/24hr?symbol=ETHUSDT: Binance spot 24h ticker. */
export const BinanceTicker24hr = z.object({
  symbol: z.string(),
  lastPrice: Decimal,
  openPrice: Decimal,
  volume: Decimal,
});

/** GET /api/v3/klines: [openTimeMs, open, high, low, close, ...], oldest first. */
export const BinanceKlines = z.array(z.tuple([z.number().int(), Decimal, Decimal, Decimal, Decimal]).rest(z.unknown()));

/** bridge "price.get" and the pushed "price" event (prices/feed.ts): the live USD prices. */
export const PriceSnapshot = z.object({
  prices: z.array(
    z.object({
      symbol: MarketSymbol,
      usd: z.string().regex(/^\d+(\.\d+)?$/).nullable(),
      at: z.number().int().nullable(),
      stale: z.boolean(),
      source: z.enum(["coinbase", "bybit", "binance", "peg"]),
    }),
  ),
});
export type PriceSnapshot = z.infer<typeof PriceSnapshot>;

export const FxRates = z.object({
  base: z.literal("USD"),
  rates: z.record(z.string(), z.number().positive()),
  source: z.enum(["coinbase", "frankfurter"]),
  asOf: z.number().int(),
});
export type FxRates = z.infer<typeof FxRates>;
