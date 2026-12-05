/**
 * Live USD prices for the app's tokens (the 13 of swap/sepolia.json), run in the sidecar (bridge.ts
 * "price.get" and the pushed "price" event).
 *
 *   ETH   Coinbase REST ticker, ETH-USD, polled every POLL_MS while the feed runs
 *   WETH  same price as ETH (1 WETH = 1 ETH; Coinbase has no WETH market)
 *   USDT, USDC, DAI, PYUSD, GHO, USDE   fixed at $1, source "peg" (decided with ast, 2026-11-23)
 *   WBTC, LINK, UNI, AAVE, EURC   `getQuotes` (the bridge: market/coinbase.ts quotes), on the same poll
 *
 * Output is always all of PRICE_SYMBOLS, in that order. A live token is null until its first price;
 * "stale" is true when its last price is older than STALE_MS (the polls have been failing). A failed
 * poll keeps the last price and is logged; the next poll comes on schedule.
 *
 * The requests are the same for everyone and say nothing about the user. The caller supplies
 * `getTicker` and `getQuotes` (the bridge sends them through Tor): the feed has no network access of
 * its own.
 */

export const PRICE_SYMBOLS = ["ETH", "WETH", "USDT", "USDC", "DAI", "WBTC", "LINK", "UNI", "AAVE", "EURC", "PYUSD", "GHO", "USDE"] as const;
export type PriceSymbol = (typeof PRICE_SYMBOLS)[number];

/** A live price from a market ticker: USD as a number, and where it came from. */
export interface Quote {
  usd: number;
  source: "coinbase" | "bybit" | "binance";
}

export interface Price {
  symbol: PriceSymbol;
  /** USD as a decimal string, or null when there's no live price. */
  usd: string | null;
  /** When the price arrived (Unix ms), or null for a peg or no price. */
  at: number | null;
  stale: boolean;
  source: "coinbase" | "bybit" | "binance" | "peg";
}

export const COINBASE_TICKER = "https://api.exchange.coinbase.com/products/ETH-USD/ticker";
export const BYBIT_ETH_TICKER = "https://api.bybit.com/v5/market/tickers?category=spot&symbol=ETHUSDT";
export const BINANCE_ETH_TICKER = "https://data-api.binance.vision/api/v3/ticker/24hr?symbol=ETHUSDT";
export const POLL_MS = 15_000;
export const STALE_MS = 60_000;

export interface PriceFeed {
  /** Starts polling if it isn't running. Safe to call many times. */
  start(): void;
  /** Stops polling. */
  stop(): void;
  /** Resolves once ETH has a price, or after timeoutMs (the first poll is still on its way). */
  ready(timeoutMs: number): Promise<void>;
  snapshot(): Price[];
}

const PEGGED = new Set<PriceSymbol>(["USDT", "USDC", "DAI", "PYUSD", "GHO", "USDE"]);
const AS_ETH = new Set<PriceSymbol>(["ETH", "WETH"]);
/** The tokens priced from `getQuotes`: everything neither pegged nor priced as ETH. */
export const QUOTED_SYMBOLS: readonly PriceSymbol[] = PRICE_SYMBOLS.filter((s) => !PEGGED.has(s) && !AS_ETH.has(s));
const DECIMAL = /^(0|[1-9]\d{0,9})(\.\d{1,18})?$/;

/** A positive finite USD number as a plain decimal string (no exponent), or null. */
function decimal(n: number | undefined): string | null {
  if (n === undefined || !Number.isFinite(n) || n <= 0) return null;
  const s = n.toFixed(10).replace(/\.?0+$/, "");
  return DECIMAL.test(s) && Number(s) > 0 ? s : null;
}

/** The ticker's price, if the body is a Coinbase ticker with a positive decimal price. */
function tickerPrice(body: unknown): string | null {
  const price = (body as { price?: unknown } | null)?.price;
  return typeof price === "string" && DECIMAL.test(price) && Number(price) > 0 ? price : null;
}

/** The ticker's price, if the body is a Bybit v5 spot ticker response with a positive decimal lastPrice. */
function bybitTickerPrice(body: unknown): string | null {
  const b = body as { retCode?: unknown; result?: { list?: Array<{ symbol?: unknown; lastPrice?: unknown }> } } | null;
  if (!b || b.retCode !== 0 || !Array.isArray(b.result?.list)) return null;
  const item = b.result.list.find((x) => x?.symbol === "ETHUSDT") ?? b.result.list[0];
  const price = item?.lastPrice;
  return typeof price === "string" && DECIMAL.test(price) && Number(price) > 0 ? price : null;
}

/** The ticker's price, if the body is a Binance spot ticker response with a positive decimal lastPrice or price. */
function binanceTickerPrice(body: unknown): string | null {
  const b = body as { lastPrice?: unknown; price?: unknown } | null;
  const price = b?.lastPrice ?? b?.price;
  return typeof price === "string" && DECIMAL.test(price) && Number(price) > 0 ? price : null;
}

export function createPriceFeed(opts: {
  /** The parsed JSON of COINBASE_TICKER. */
  getTicker: () => Promise<unknown>;
  /** Optional fallback: the parsed JSON of BYBIT_ETH_TICKER when Coinbase fails or returns no usable price. */
  getFallbackTicker?: () => Promise<unknown>;
  /** Optional third fallback: the parsed JSON of BINANCE_ETH_TICKER when Coinbase and Bybit fail. */
  getBinanceTicker?: () => Promise<unknown>;
  /** Live prices for QUOTED_SYMBOLS; a symbol left out keeps its last price. */
  getQuotes?: (symbols: readonly PriceSymbol[]) => Promise<Partial<Record<PriceSymbol, Quote>>>;
  now?: () => number;
  /** Called with a fresh snapshot after every poll. */
  onUpdate?: (prices: Price[]) => void;
  log?: (msg: string) => void;
}): PriceFeed {
  const now = opts.now ?? Date.now;
  const log = opts.log ?? ((m: string) => console.error(m));

  let running = false;
  let run = 0; // the current run; a poll that finishes after stop() or a restart is ignored
  let timer: ReturnType<typeof setTimeout> | undefined;
  type Live = { usd: string; at: number; source: Quote["source"] };
  let eth: Live | null = null;
  const quoted = new Map<PriceSymbol, Live>();
  const waiting = new Set<() => void>();

  function snapshot(): Price[] {
    const t = now();
    return PRICE_SYMBOLS.map((symbol) => {
      if (PEGGED.has(symbol)) return { symbol, usd: "1", at: null, stale: false, source: "peg" as const };
      const live = AS_ETH.has(symbol) ? eth : (quoted.get(symbol) ?? null);
      return { symbol, usd: live?.usd ?? null, at: live?.at ?? null, stale: live !== null && t - live.at > STALE_MS, source: live?.source ?? ("coinbase" as const) };
    });
  }

  async function poll(mine: number) {
    timer = undefined;
    // Asked alongside ETH, not after it: one slow market must not hold up the other.
    const quoting = opts.getQuotes
      ? opts.getQuotes(QUOTED_SYMBOLS).catch((e: unknown) => {
          log(`[prices] token quotes failed: ${e instanceof Error ? e.name : "error"}`);
          return null;
        })
      : null;
    let primaryErr: unknown = null;
    let resolved: { usd: string; source: "coinbase" | "bybit" | "binance" } | null = null;
    try {
      const price = tickerPrice(await opts.getTicker());
      if (mine !== run) return;
      if (price !== null) resolved = { usd: price, source: "coinbase" };
      else log("[prices] the Coinbase ticker had no usable price");
    } catch (e) {
      if (mine !== run) return;
      primaryErr = e;
    }

    if (resolved === null && opts.getFallbackTicker) {
      try {
        const fallbackPrice = bybitTickerPrice(await opts.getFallbackTicker());
        if (mine !== run) return;
        if (fallbackPrice !== null) resolved = { usd: fallbackPrice, source: "bybit" };
        else log("[prices] the Bybit fallback ticker had no usable price");
      } catch (e) {
        if (mine !== run) return;
        log(`[prices] Bybit fallback poll failed: ${e instanceof Error ? e.name : "error"}`);
      }
    }

    if (resolved === null && opts.getBinanceTicker) {
      try {
        const binancePrice = binanceTickerPrice(await opts.getBinanceTicker());
        if (mine !== run) return;
        if (binancePrice !== null) resolved = { usd: binancePrice, source: "binance" };
        else log("[prices] the Binance fallback ticker had no usable price");
      } catch (e) {
        if (mine !== run) return;
        log(`[prices] Binance fallback poll failed: ${e instanceof Error ? e.name : "error"}`);
      }
    }

    if (resolved !== null) {
      eth = { usd: resolved.usd, at: now(), source: resolved.source };
      for (const done of waiting) done();
    } else if (primaryErr !== null) {
      log(`[prices] price poll failed: ${primaryErr instanceof Error ? primaryErr.name : "error"}`);
    }

    const quotes = quoting ? await quoting : null;
    if (mine !== run) return;
    if (quotes) {
      const at = now();
      for (const symbol of QUOTED_SYMBOLS) {
        const usd = decimal(quotes[symbol]?.usd);
        if (usd !== null) quoted.set(symbol, { usd, at, source: quotes[symbol]!.source });
      }
    }

    opts.onUpdate?.(snapshot());
    timer = setTimeout(() => void poll(mine), POLL_MS);
  }

  return {
    start() {
      if (running) return;
      running = true;
      void poll(++run);
    },
    stop() {
      running = false;
      run++;
      clearTimeout(timer);
      timer = undefined;
    },
    ready(timeoutMs) {
      if (eth) return Promise.resolve();
      return new Promise((resolve) => {
        const done = () => {
          clearTimeout(timeout);
          waiting.delete(done);
          resolve();
        };
        const timeout = setTimeout(done, timeoutMs);
        waiting.add(done);
      });
    },
    snapshot,
  };
}
