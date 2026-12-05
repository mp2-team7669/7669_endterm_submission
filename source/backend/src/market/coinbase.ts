/**
 * Market data for the Markets screens, from Coinbase's public REST API (no key; run in the sidecar,
 * bridge "market.overview" / "market.history").
 *
 *   ETH, WETH   ETH-USD (1 WETH = 1 ETH; Coinbase has no WETH market, as in prices/feed.ts)
 *   WBTC        BTC-USD (1 WBTC = 1 BTC; Coinbase suspended WBTC trading in Dec 2024)
 *   LINK, UNI, AAVE, USDT, EURC   their own USD market (EURC follows the euro)
 *   USDC, DAI, PYUSD, GHO, USDE   shown at the $1 peg, with no changes, volume or chart
 *
 * Bybit and Binance (USDT pairs) are the fallbacks where they list the token: ETH, WBTC (as BTC),
 * LINK, UNI and AAVE.
 *
 * Market cap and FDV aren't on Coinbase, so they're null until there's a source for them
 * (TODO(backend): CoinGecko, which needs an API key to stay within its rate limit).
 *
 * Every response is validated (schema.ts) and cached per product, so the screens can ask often.
 * Requests carry nothing about the user: the same public URLs for everyone.
 */
import { PRICE_SYMBOLS, type PriceSymbol, type Quote } from "../prices/feed";
import { BinanceKlines, BinanceTicker24hr, BybitKlineResponse, BybitTickersResponse, CoinbaseCandles, CoinbaseStats, type ChartRange, type MarketHistory, type MarketOverview, type MarketRow, type MarketSourcePreference } from "./schema";

export const COINBASE_REST = "https://api.exchange.coinbase.com";
export const BYBIT_REST = "https://api.bybit.com/v5/market";
export const BINANCE_REST = "https://data-api.binance.vision/api/v3";
const REQUEST_TIMEOUT_MS = 10_000;
/** Coinbase returns at most 300 candles per request when a time window is given. */
const MAX_CANDLES = 300;
/** Bybit and Binance return at most 1000 klines per request. */
const BYBIT_MAX_KLINES = 1000;
const BINANCE_MAX_KLINES = 1000;
const DAY_MS = 86_400_000;

const PEG = { USDC: null, DAI: null, PYUSD: null, GHO: null, USDE: null } as const;
const PRODUCT: Record<PriceSymbol, string | null> = {
  ...PEG,
  ETH: "ETH-USD",
  WETH: "ETH-USD",
  WBTC: "BTC-USD",
  LINK: "LINK-USD",
  UNI: "UNI-USD",
  AAVE: "AAVE-USD",
  USDT: "USDT-USD",
  EURC: "EURC-USD",
};
const USDT_PAIRS: Record<PriceSymbol, string | null> = {
  ...PEG,
  ETH: "ETHUSDT",
  WETH: "ETHUSDT",
  WBTC: "BTCUSDT",
  LINK: "LINKUSDT",
  UNI: "UNIUSDT",
  AAVE: "AAVEUSDT",
  USDT: null,
  EURC: null,
};
const BYBIT_SYMBOL = USDT_PAIRS;
const BINANCE_SYMBOL = USDT_PAIRS;
/** Priced from another asset's market (WETH as ETH, WBTC as BTC): that market's volume isn't theirs. */
const PROXY_PRICED = new Set<PriceSymbol>(["WETH", "WBTC"]);

/** Launch on Ethereum: ETH mainnet, then each token's contract or public launch. */
const LAUNCHED: Record<PriceSymbol, string> = {
  ETH: "2015-07-30",
  WETH: "2017-12-18",
  USDT: "2017-11-28",
  USDC: "2018-09-26",
  DAI: "2019-11-18",
  WBTC: "2019-01-31",
  LINK: "2017-09-16",
  UNI: "2020-09-16",
  AAVE: "2020-10-02",
  EURC: "2022-06-30",
  PYUSD: "2023-08-07",
  GHO: "2023-07-15",
  USDE: "2024-02-19",
};

/** Candle size, how far back, and how long a cached chart stays fresh, per range. */
const RANGE: Record<ChartRange, { granularity: number; bybitInterval: string; binanceInterval: string; spanMs: number | null; ttlMs: number }> = {
  "1H": { granularity: 60, bybitInterval: "1", binanceInterval: "1m", spanMs: 3_600_000, ttlMs: 30_000 },
  "1D": { granularity: 300, bybitInterval: "5", binanceInterval: "5m", spanMs: DAY_MS, ttlMs: 60_000 },
  "1W": { granularity: 3600, bybitInterval: "60", binanceInterval: "1h", spanMs: 7 * DAY_MS, ttlMs: 5 * 60_000 },
  "1M": { granularity: 21600, bybitInterval: "240", binanceInterval: "4h", spanMs: 30 * DAY_MS, ttlMs: 10 * 60_000 },
  "1Y": { granularity: 86400, bybitInterval: "D", binanceInterval: "1d", spanMs: 365 * DAY_MS, ttlMs: 60 * 60_000 },
  All: { granularity: 86400, bybitInterval: "D", binanceInterval: "1d", spanMs: null, ttlMs: 6 * 60 * 60_000 },
};
const OVERVIEW_TTL_MS = 60_000;

type Candle = { t: number; close: number };

export interface CoinbaseMarket {
  overview(opts?: { source?: MarketSourcePreference }): Promise<MarketOverview>;
  history(symbol: PriceSymbol, range: ChartRange, opts?: { source?: MarketSourcePreference }): Promise<MarketHistory>;
  /** Last prices only (the price feed's live tokens); a token no market answered for is left out. */
  quotes(symbols: readonly PriceSymbol[]): Promise<Partial<Record<PriceSymbol, Quote>>>;
}

/** `fetch` is required: the bridge passes its Tor route (server/egress.ts), so market data never goes direct. */
export function createCoinbaseMarket(opts: { fetch: typeof fetch; now?: () => number }): CoinbaseMarket {
  const doFetch = opts.fetch;
  const now = opts.now ?? Date.now;
  const cache = new Map<string, { at: number; value: Promise<unknown> }>();

  /** Caches a promise per key for `ttlMs`; a failed request isn't kept. */
  function cached<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<T> {
    const hit = cache.get(key);
    if (hit && now() - hit.at < ttlMs) return hit.value as Promise<T>;
    const value = load();
    cache.set(key, { at: now(), value });
    value.catch(() => cache.delete(key));
    return value;
  }

  async function getJson(baseUrl: string, label: string, path: string): Promise<unknown> {
    let res: Response;
    try {
      res = await doFetch(`${baseUrl}${path}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    } catch (e) {
      if (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")) throw new Error(`${label} did not answer in time.`);
      throw new Error(`${label} could not be reached.`);
    }
    if (!res.ok) {
      // The public endpoint and the service's own message say which request it refused (no address or key is in either).
      const why = (await res.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 100);
      throw new Error(`${label} answered HTTP ${res.status}. (${path.split("?")[0]}${why ? `: ${why}` : ""})`);
    }
    return res.json();
  }

  const get = (path: string) => getJson(COINBASE_REST, "Coinbase", path);
  const getBybit = (path: string) => getJson(BYBIT_REST, "Bybit", path);
  const getBinance = (path: string) => getJson(BINANCE_REST, "Binance", path);

  const stats = (product: string) => cached(`stats:${product}`, OVERVIEW_TTL_MS, async () => CoinbaseStats.parse(await get(`/products/${product}/stats`)));
  const bybitTicker = (sym: string) =>
    cached(`bybit:ticker:${sym}`, OVERVIEW_TTL_MS, async () => {
      const parsed = BybitTickersResponse.parse(await getBybit(`/tickers?category=spot&symbol=${sym}`));
      const hit = parsed.result.list.find((x) => x.symbol === sym);
      if (!hit) throw new Error(`Bybit did not return ${sym}.`);
      return hit;
    });
  const binanceTicker = (sym: string) =>
    cached(`binance:ticker:${sym}`, OVERVIEW_TTL_MS, async () => BinanceTicker24hr.parse(await getBinance(`/ticker/24hr?symbol=${sym}`)));

  /** Closes between `from` and `to` (ms), oldest first, in windows of at most 300 candles. */
  async function candles(product: string, granularity: number, from: number, to: number): Promise<Candle[]> {
    const step = MAX_CANDLES * granularity * 1000;
    const windows: [number, number][] = [];
    for (let end = to; end > from; end -= step) windows.push([Math.max(from, end - step), end]);
    // One window at a time: "All" can be ~14 requests, and Coinbase allows about 10 a second.
    const byTime = new Map<number, number>();
    for (const [s, e] of windows) {
      const page = CoinbaseCandles.parse(await get(`/products/${product}/candles?granularity=${granularity}&start=${new Date(s).toISOString()}&end=${new Date(e).toISOString()}`));
      for (const [t, , , , close] of page) if (close > 0) byTime.set(t * 1000, close);
    }
    return [...byTime].map(([t, close]) => ({ t, close })).sort((a, b) => a.t - b.t);
  }

  /** Bybit klines between `from` and `to` (ms), oldest first, paginated in chunks of up to 1000. */
  async function bybitCandles(sym: string, interval: string, from: number, to: number): Promise<Candle[]> {
    const byTime = new Map<number, number>();
    let end = to;
    for (let pageIdx = 0; pageIdx < 20 && end > from; pageIdx++) {
      const parsed = BybitKlineResponse.parse(await getBybit(`/kline?category=spot&symbol=${sym}&interval=${interval}&start=${from}&end=${end}&limit=${BYBIT_MAX_KLINES}`));
      if (parsed.result.list.length === 0) break;
      let minT = end;
      for (const row of parsed.result.list) {
        const t = row[0];
        const close = row[4];
        if (close > 0) byTime.set(t, close);
        if (t < minT) minT = t;
      }
      if (parsed.result.list.length < BYBIT_MAX_KLINES || minT >= end) break;
      end = minT - 1;
    }
    return [...byTime].map(([t, close]) => ({ t, close })).sort((a, b) => a.t - b.t);
  }

  /** Binance klines between `from` and `to` (ms), oldest first, paginated in chunks of up to 1000. */
  async function binanceCandles(sym: string, interval: string, from: number, to: number): Promise<Candle[]> {
    const byTime = new Map<number, number>();
    let start = from;
    for (let pageIdx = 0; pageIdx < 20 && start < to; pageIdx++) {
      const page = BinanceKlines.parse(await getBinance(`/klines?symbol=${sym}&interval=${interval}&startTime=${start}&endTime=${to}&limit=${BINANCE_MAX_KLINES}`));
      if (page.length === 0) break;
      let maxT = start;
      for (const row of page) {
        const t = row[0];
        const close = row[4];
        if (close > 0) byTime.set(t, close);
        if (t > maxT) maxT = t;
      }
      if (page.length < BINANCE_MAX_KLINES || maxT <= start) break;
      start = maxT + 1;
    }
    return [...byTime].map(([t, close]) => ({ t, close })).sort((a, b) => a.t - b.t);
  }

  /** Daily closes for the last year (for the 7d / 30d / 6m / 1y changes), cached like the overview. */
  const daily = (product: string) => cached(`daily:${product}`, 10 * 60_000, () => candles(product, 86400, now() - 366 * DAY_MS, now()));
  const bybitDaily = (sym: string) => cached(`bybit:daily:${sym}`, 10 * 60_000, () => bybitCandles(sym, "D", now() - 366 * DAY_MS, now()));
  const binanceDaily = (sym: string) => cached(`binance:daily:${sym}`, 10 * 60_000, () => binanceCandles(sym, "1d", now() - 366 * DAY_MS, now()));

  /** % change from the last close at or before `daysAgo` to `last`; null if the history doesn't reach back that far. */
  function changeSince(days: Candle[], daysAgo: number, last: number): number | null {
    const cutoff = now() - daysAgo * DAY_MS;
    const before = days.filter((c) => c.t <= cutoff).at(-1);
    return before ? ((last - before.close) / before.close) * 100 : null;
  }

  function pegRow(symbol: PriceSymbol): MarketRow {
    return {
      symbol,
      priceUsd: 1,
      change: { "24h": null, "7d": null, "30d": null, "6m": null, "1y": null },
      volume24hUsd: null,
      marketCapUsd: null,
      fdvUsd: null,
      launched: LAUNCHED[symbol],
      source: "peg",
    };
  }

  async function coinbaseRow(symbol: PriceSymbol): Promise<MarketRow> {
    const product = PRODUCT[symbol];
    if (!product) return pegRow(symbol);
    const [s, days] = await Promise.all([stats(product), daily(product)]);
    return {
      symbol,
      marketCapUsd: null,
      fdvUsd: null,
      launched: LAUNCHED[symbol],
      priceUsd: s.last,
      change: {
        "24h": s.open > 0 ? ((s.last - s.open) / s.open) * 100 : null,
        "7d": changeSince(days, 7, s.last),
        "30d": changeSince(days, 30, s.last),
        "6m": changeSince(days, 182, s.last),
        "1y": changeSince(days, 365, s.last),
      },
      // WETH is priced as ETH (WBTC as BTC), but ETH-USD's volume isn't WETH's: there's no market of its own to measure.
      volume24hUsd: PROXY_PRICED.has(symbol) ? null : s.volume * s.last,
      source: "coinbase",
    };
  }

  async function bybitRow(symbol: PriceSymbol): Promise<MarketRow> {
    const sym = BYBIT_SYMBOL[symbol];
    if (!sym) return pegRow(symbol);
    const [t, days] = await Promise.all([bybitTicker(sym), bybitDaily(sym)]);
    return {
      symbol,
      marketCapUsd: null,
      fdvUsd: null,
      launched: LAUNCHED[symbol],
      priceUsd: t.lastPrice,
      change: {
        "24h": t.prevPrice24h > 0 ? ((t.lastPrice - t.prevPrice24h) / t.prevPrice24h) * 100 : null,
        "7d": changeSince(days, 7, t.lastPrice),
        "30d": changeSince(days, 30, t.lastPrice),
        "6m": changeSince(days, 182, t.lastPrice),
        "1y": changeSince(days, 365, t.lastPrice),
      },
      volume24hUsd: PROXY_PRICED.has(symbol) ? null : t.volume24h * t.lastPrice,
      source: "bybit",
    };
  }

  async function binanceRow(symbol: PriceSymbol): Promise<MarketRow> {
    const sym = BINANCE_SYMBOL[symbol];
    if (!sym) return pegRow(symbol);
    const [t, days] = await Promise.all([binanceTicker(sym), binanceDaily(sym)]);
    return {
      symbol,
      marketCapUsd: null,
      fdvUsd: null,
      launched: LAUNCHED[symbol],
      priceUsd: t.lastPrice,
      change: {
        "24h": t.openPrice > 0 ? ((t.lastPrice - t.openPrice) / t.openPrice) * 100 : null,
        "7d": changeSince(days, 7, t.lastPrice),
        "30d": changeSince(days, 30, t.lastPrice),
        "6m": changeSince(days, 182, t.lastPrice),
        "1y": changeSince(days, 365, t.lastPrice),
      },
      volume24hUsd: PROXY_PRICED.has(symbol) ? null : t.volume * t.lastPrice,
      source: "binance",
    };
  }

  async function withFallback<T>(attempts: Array<() => Promise<T>>): Promise<T> {
    let firstErr: unknown;
    for (const attempt of attempts) {
      try {
        return await attempt();
      } catch (e) {
        if (firstErr === undefined) firstErr = e;
      }
    }
    throw firstErr;
  }

  async function row(symbol: PriceSymbol, preferred: MarketSourcePreference = "coinbase"): Promise<MarketRow> {
    const order: MarketSourcePreference[] = preferred === "bybit" ? ["bybit", "coinbase"] : ["coinbase", "bybit"];
    const attempts: Array<() => Promise<MarketRow>> = [];
    for (const src of order) {
      if (src === "coinbase" && PRODUCT[symbol]) attempts.push(() => coinbaseRow(symbol));
      if (src === "bybit" && BYBIT_SYMBOL[symbol]) attempts.push(() => bybitRow(symbol));
    }
    if (BINANCE_SYMBOL[symbol]) attempts.push(() => binanceRow(symbol));
    if (attempts.length === 0) return pegRow(symbol);
    return withFallback(attempts);
  }

  /** The token's last price: Coinbase, then Bybit, then Binance; null for a pegged token. */
  function quote(symbol: PriceSymbol): Promise<Quote> | null {
    const product = PRODUCT[symbol];
    const bybitSym = BYBIT_SYMBOL[symbol];
    const binanceSym = BINANCE_SYMBOL[symbol];
    const attempts: Array<() => Promise<Quote>> = [];
    if (product) attempts.push(async () => ({ usd: (await stats(product)).last, source: "coinbase" }));
    if (bybitSym) attempts.push(async () => ({ usd: (await bybitTicker(bybitSym)).lastPrice, source: "bybit" }));
    if (binanceSym) attempts.push(async () => ({ usd: (await binanceTicker(binanceSym)).lastPrice, source: "binance" }));
    return attempts.length === 0 ? null : withFallback(attempts);
  }

  return {
    async overview(opts) {
      const preferred = opts?.source ?? "coinbase";
      const settled = await Promise.allSettled(PRICE_SYMBOLS.map((s) => row(s, preferred)));
      const rows = settled.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
      // A token whose markets all failed is left out of the table; with no live market at all there's nothing to show.
      const failed = settled.find((r) => r.status === "rejected");
      if (failed && !rows.some((r) => r.source !== "peg")) throw failed.reason;
      return { rows, asOf: now() };
    },
    async quotes(symbols) {
      const out: Partial<Record<PriceSymbol, Quote>> = {};
      await Promise.all(
        symbols.map(async (symbol) => {
          const q = await quote(symbol)?.catch(() => null);
          if (q) out[symbol] = q;
        }),
      );
      return out;
    },
    async history(symbol, range, opts) {
      const preferred = opts?.source ?? "coinbase";
      const product = PRODUCT[symbol];
      const bybitSym = BYBIT_SYMBOL[symbol];
      const binanceSym = BINANCE_SYMBOL[symbol];
      const spec = RANGE[range];
      const from = spec.spanMs === null ? Date.parse(`${LAUNCHED[symbol]}T00:00:00Z`) : now() - spec.spanMs;
      const order: MarketSourcePreference[] = preferred === "bybit" ? ["bybit", "coinbase"] : ["coinbase", "bybit"];
      const attempts: Array<() => Promise<MarketHistory>> = [];
      for (const src of order) {
        if (src === "coinbase" && product) {
          attempts.push(async () => {
            const series = await cached(`history:${product}:${range}`, spec.ttlMs, () => candles(product, spec.granularity, from, now()));
            return { symbol, range, points: series.map((c): [number, number] => [c.t, c.close]), source: "coinbase" };
          });
        }
        if (src === "bybit" && bybitSym) {
          attempts.push(async () => {
            const series = await cached(`bybit:history:${bybitSym}:${range}`, spec.ttlMs, () => bybitCandles(bybitSym, spec.bybitInterval, from, now()));
            return { symbol, range, points: series.map((c): [number, number] => [c.t, c.close]), source: "bybit" };
          });
        }
      }
      if (binanceSym) {
        attempts.push(async () => {
          const series = await cached(`binance:history:${binanceSym}:${range}`, spec.ttlMs, () => binanceCandles(binanceSym, spec.binanceInterval, from, now()));
          return { symbol, range, points: series.map((c): [number, number] => [c.t, c.close]), source: "binance" };
        });
      }
      if (attempts.length === 0) return { symbol, range, points: [], source: "peg" };
      return withFallback(attempts);
    },
  };
}
