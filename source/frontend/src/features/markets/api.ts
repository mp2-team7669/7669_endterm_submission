/**
 * Everything the Markets screens ask of the backend, in one file; every reply is validated.
 * Coinbase market data through the sidecar (backend/src/market/coinbase.ts) and the live prices of
 * the price feed (backend/src/prices/feed.ts), and RSS news (backend/src/news/feed.ts).
 */
import { call } from "@/lib/backend";
import { NewsFeed } from "@paws/core/news";
import { FxRates, MarketHistory, MarketOverview, PriceSnapshot, type ChartRange, type MarketSourcePreference, type MarketSymbol } from "@paws/core/market";

export const getOverview = async (source?: MarketSourcePreference) =>
  MarketOverview.parse(await call("market.overview", source ? { source } : undefined));

export const getHistory = async (symbol: MarketSymbol, range: ChartRange, source?: MarketSourcePreference) =>
  MarketHistory.parse(await call("market.history", { symbol, range, ...(source ? { source } : {}) }));

/** Latest prices; the first call also starts the price polling (over Tor), after which updates arrive as events. */
export const getPrices = async () => PriceSnapshot.parse(await call("price.get"));

/** USD -> fiat conversion rates (Coinbase primary, Frankfurter fallback). */
export const getFxRates = async (currency: string) => FxRates.parse(await call("fx.rates", { currency }));

/** The pushed "price" event's payload, or null if it doesn't have the expected shape. */
export const parsePriceEvent = (data: unknown) => PriceSnapshot.safeParse(data).data ?? null;

/** Headlines from the first news source that answers (a primary source, then its fallbacks), over Tor. */
export const getNews = async () => NewsFeed.parse(await call("news.latest"));
