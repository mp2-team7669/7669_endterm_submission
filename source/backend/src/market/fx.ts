/**
 * USD -> fiat exchange rates for portfolio display in the user's selected currency (USD, INR, EUR).
 * Primary: Coinbase v2 exchange-rates; fallback: Frankfurter v2 rate endpoint.
 */
export const COINBASE_FX_URL = "https://api.coinbase.com/v2/exchange-rates?currency=USD";
export const FRANKFURTER_FX_BASE = "https://api.frankfurter.dev/v2/rate/usd";
const FX_TTL_MS = 5 * 60_000;
const REQUEST_TIMEOUT_MS = 10_000;

export interface FxRatesResult {
  base: "USD";
  rates: Record<string, number>;
  source: "coinbase" | "frankfurter";
  asOf: number;
}

export function createFxFeed(opts: { fetch: typeof fetch; now?: () => number }) {
  const doFetch = opts.fetch;
  const now = opts.now ?? Date.now;
  const cache = new Map<string, { at: number; value: Promise<FxRatesResult> }>();

  async function getJson(url: string, label: string): Promise<unknown> {
    const res = await doFetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`${label} answered HTTP ${res.status}`);
    return res.json();
  }

  async function fromCoinbase(): Promise<FxRatesResult> {
    const body = (await getJson(COINBASE_FX_URL, "Coinbase FX")) as { data?: { rates?: Record<string, string> } } | null;
    const raw = body?.data?.rates;
    if (!raw || typeof raw !== "object") throw new Error("Invalid Coinbase FX response");
    const rates: Record<string, number> = { USD: 1 };
    for (const [k, v] of Object.entries(raw)) {
      const n = Number(v);
      if (Number.isFinite(n) && n > 0) rates[k.toUpperCase()] = n;
    }
    return { base: "USD", rates, source: "coinbase", asOf: now() };
  }

  async function fromFrankfurter(currency: string): Promise<FxRatesResult> {
    const code = currency.trim().toUpperCase();
    if (code === "USD") return { base: "USD", rates: { USD: 1 }, source: "frankfurter", asOf: now() };
    const body = (await getJson(`${FRANKFURTER_FX_BASE}/${code.toLowerCase()}`, "Frankfurter FX")) as {
      rate?: unknown;
      rates?: Record<string, unknown>;
    } | null;
    const rawRate = body?.rate ?? body?.rates?.[code];
    const n = typeof rawRate === "number" ? rawRate : Number(rawRate);
    if (!Number.isFinite(n) || n <= 0) throw new Error("Invalid Frankfurter FX response");
    return { base: "USD", rates: { USD: 1, [code]: n }, source: "frankfurter", asOf: now() };
  }

  return {
    rates(currency = "USD"): Promise<FxRatesResult> {
      const code = currency.trim().toUpperCase() || "USD";
      if (code === "USD") return Promise.resolve({ base: "USD", rates: { USD: 1 }, source: "coinbase", asOf: now() });
      const hit = cache.get(code);
      if (hit && now() - hit.at < FX_TTL_MS) return hit.value;
      const value = fromCoinbase().catch(() => fromFrankfurter(code));
      cache.set(code, { at: now(), value });
      value.catch(() => cache.delete(code));
      return value;
    },
  };
}
