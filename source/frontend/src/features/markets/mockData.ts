// Token info for the Markets screens (names, descriptions) and the sample data the browser preview
// shows. In the desktop app the numbers come from Coinbase (useMarketTokens.ts); news is still sample.
import { CHART_RANGES, type ChartRange, type MarketSymbol } from "@paws/core/market";

export type { ChartRange };

export interface MarketToken {
  symbol: MarketSymbol;
  name: string;
  priceUsd: number;
  /** A stablecoin (pegged to a currency): the chart shows 4 decimals. */
  stable: boolean;
  /** % change over each period; null when there's no market for it (a pegged stablecoin) or no data. */
  change: { "1h": number | null; "24h": number | null; "7d": number | null; "30d": number | null; "6m": number | null; "1y": number | null };
  /** Null when there's no source for it yet (shown as "—"). */
  volume24hUsd: number | null;
  marketCapUsd: number | null;
  fdvUsd: number | null;
  /** "coinbase" | "bybit" | "binance": live market data. "peg": shown at $1 (no USD market). "sample": browser preview. */
  source: "coinbase" | "bybit" | "binance" | "peg" | "sample";
  /** Years since launch on Ethereum. */
  ageYears: number;
  about: string;
  /** Networks it's available on in PAWS (Ethereum only for now). */
  networks: string[];
}

/** The one network listed for now. */
export const marketNetworks = ["Ethereum"] as const;

export const marketTokens: MarketToken[] = [
  {
    symbol: "ETH",
    name: "Ethereum",
    priceUsd: 3435.41,
    stable: false,
    source: "sample",
    change: { "1h": 0.3, "24h": 2.4, "7d": 5.1, "30d": 11.8, "6m": 18.6, "1y": 31.2 },
    volume24hUsd: 18.2e9,
    marketCapUsd: 413e9,
    fdvUsd: 413e9,
    ageYears: 11,
    about: "Ether is the native coin of Ethereum. It pays for network fees and is used across apps on Ethereum and its Layer 2 networks.",
    networks: ["Ethereum"],
  },
  {
    symbol: "WETH",
    name: "Wrapped Ether",
    priceUsd: 3434.98,
    stable: false,
    source: "sample",
    change: { "1h": 0.3, "24h": 2.4, "7d": 5.0, "30d": 11.7, "6m": 18.5, "1y": 31.0 },
    volume24hUsd: 1.9e9,
    marketCapUsd: 9.6e9,
    fdvUsd: 9.6e9,
    ageYears: 9,
    about: "WETH is ETH wrapped as an ERC-20 token, one for one, so apps like Uniswap can handle it like any other token. You can unwrap it back to ETH any time.",
    networks: ["Ethereum"],
  },
  {
    symbol: "USDC",
    name: "USD Coin",
    priceUsd: 1.0,
    stable: true,
    source: "sample",
    change: { "1h": 0.0, "24h": -0.01, "7d": 0.0, "30d": 0.01, "6m": 0.01, "1y": 0.0 },
    volume24hUsd: 6.4e9,
    marketCapUsd: 36.1e9,
    fdvUsd: 36.1e9,
    ageYears: 7,
    about: "USDC is a stablecoin meant to stay at $1. It's widely used for payments and for moving money between apps on Ethereum and Layer 2s.",
    networks: ["Ethereum"],
  },
  {
    symbol: "DAI",
    name: "Dai",
    priceUsd: 1.0,
    stable: true,
    source: "sample",
    change: { "1h": 0.0, "24h": 0.0, "7d": 0.0, "30d": 0.01, "6m": -0.02, "1y": 0.01 },
    volume24hUsd: 310e6,
    marketCapUsd: 5.3e9,
    fdvUsd: 5.3e9,
    ageYears: 9,
    about: "Dai is a decentralised stablecoin that aims to stay at $1. It's backed by crypto deposited in Maker vaults rather than by a single company.",
    networks: ["Ethereum"],
  },
  {
    symbol: "USDT",
    name: "Tether",
    priceUsd: 1.0,
    stable: true,
    source: "sample",
    change: { "1h": 0.0, "24h": 0.01, "7d": -0.01, "30d": 0.0, "6m": 0.0, "1y": 0.02 },
    volume24hUsd: 42.7e9,
    marketCapUsd: 138e9,
    fdvUsd: 138e9,
    ageYears: 9,
    about: "Tether (USDT) is the largest stablecoin by size. It's meant to stay at $1 and is mostly used for trading and moving dollars between exchanges.",
    networks: ["Ethereum"],
  },
  {
    symbol: "WBTC",
    name: "Wrapped Bitcoin",
    priceUsd: 97120.4,
    stable: false,
    source: "sample",
    change: { "1h": 0.2, "24h": 1.1, "7d": 3.4, "30d": 6.2, "6m": 14.9, "1y": 38.5 },
    volume24hUsd: 240e6,
    marketCapUsd: 12.1e9,
    fdvUsd: 12.1e9,
    ageYears: 6,
    about: "WBTC is bitcoin as an ERC-20 token on Ethereum, backed one for one by BTC held by a custodian. PAWS prices it as BTC.",
    networks: ["Ethereum"],
  },
  {
    symbol: "LINK",
    name: "Chainlink",
    priceUsd: 18.42,
    stable: false,
    source: "sample",
    change: { "1h": 0.4, "24h": 3.1, "7d": 6.8, "30d": 9.4, "6m": 21.3, "1y": 44.0 },
    volume24hUsd: 620e6,
    marketCapUsd: 11.5e9,
    fdvUsd: 11.5e9,
    ageYears: 9,
    about: "LINK is the token of Chainlink, the oracle network that brings outside data such as prices onto Ethereum. It pays the node operators who supply that data.",
    networks: ["Ethereum"],
  },
  {
    symbol: "UNI",
    name: "Uniswap",
    priceUsd: 9.87,
    stable: false,
    source: "sample",
    change: { "1h": 0.1, "24h": -1.2, "7d": 2.5, "30d": 4.8, "6m": -6.1, "1y": 12.7 },
    volume24hUsd: 210e6,
    marketCapUsd: 5.9e9,
    fdvUsd: 5.9e9,
    ageYears: 6,
    about: "UNI is the governance token of Uniswap, the largest exchange app on Ethereum. Holders vote on changes to the protocol.",
    networks: ["Ethereum"],
  },
  {
    symbol: "AAVE",
    name: "Aave",
    priceUsd: 182.6,
    stable: false,
    source: "sample",
    change: { "1h": 0.3, "24h": 2.2, "7d": 5.9, "30d": 12.1, "6m": 30.4, "1y": 61.8 },
    volume24hUsd: 340e6,
    marketCapUsd: 2.7e9,
    fdvUsd: 2.7e9,
    ageYears: 6,
    about: "AAVE is the governance token of Aave, a lending app where people deposit tokens to earn interest or borrow against them.",
    networks: ["Ethereum"],
  },
  {
    symbol: "EURC",
    name: "Euro Coin",
    priceUsd: 1.16,
    stable: true,
    source: "sample",
    change: { "1h": 0.0, "24h": 0.1, "7d": -0.3, "30d": 0.6, "6m": 2.4, "1y": 6.1 },
    volume24hUsd: 28e6,
    marketCapUsd: 210e6,
    fdvUsd: 210e6,
    ageYears: 4,
    about: "EURC is Circle's euro stablecoin, meant to stay at one euro. Its dollar price moves with the euro.",
    networks: ["Ethereum"],
  },
  {
    symbol: "PYUSD",
    name: "PayPal USD",
    priceUsd: 1.0,
    stable: true,
    source: "sample",
    change: { "1h": 0.0, "24h": 0.0, "7d": 0.01, "30d": 0.0, "6m": -0.01, "1y": 0.0 },
    volume24hUsd: 45e6,
    marketCapUsd: 1.1e9,
    fdvUsd: 1.1e9,
    ageYears: 3,
    about: "PYUSD is PayPal's stablecoin, meant to stay at $1. It's issued by Paxos and can move between PayPal and Ethereum.",
    networks: ["Ethereum"],
  },
  {
    symbol: "GHO",
    name: "GHO",
    priceUsd: 1.0,
    stable: true,
    source: "sample",
    change: { "1h": 0.0, "24h": 0.01, "7d": -0.02, "30d": 0.01, "6m": 0.03, "1y": -0.04 },
    volume24hUsd: 9e6,
    marketCapUsd: 190e6,
    fdvUsd: 190e6,
    ageYears: 3,
    about: "GHO is Aave's stablecoin, meant to stay at $1. It's minted by borrowing against deposits in Aave.",
    networks: ["Ethereum"],
  },
  {
    symbol: "USDE",
    name: "Ethena USDe",
    priceUsd: 1.0,
    stable: true,
    source: "sample",
    change: { "1h": 0.0, "24h": 0.0, "7d": 0.01, "30d": -0.01, "6m": 0.0, "1y": 0.02 },
    volume24hUsd: 120e6,
    marketCapUsd: 5.4e9,
    fdvUsd: 5.4e9,
    ageYears: 2,
    about: "USDe is Ethena's synthetic dollar, meant to stay at $1. It's backed by crypto paired with short futures positions rather than by bank deposits.",
    networks: ["Ethereum"],
  },
];


// ---------------------------------------------------------------- news

export interface NewsItem {
  id: string;
  /** The publisher, e.g. "The Block". */
  source: string;
  /** Unix ms; null when the feed gave no date. */
  publishedAt: number | null;
  title: string;
  /** The article on the publisher's site; null for sample news. */
  url: string | null;
  /** Tokens it's about; empty = general Ethereum news. */
  symbols: MarketSymbol[];
}

const minutesAgo = (m: number) => Date.now() - m * 60_000;

/** Browser preview only: the desktop app reads real feeds (useNews.ts). */
export const mockNews: NewsItem[] = [
  { id: "n1", source: "CoinDesk", publishedAt: minutesAgo(120), title: "Ethereum gas fees drop to their lowest this year", url: null, symbols: ["ETH"] },
  { id: "n2", source: "The Block", publishedAt: minutesAgo(180), title: "USDC supply on Ethereum keeps growing", url: null, symbols: ["USDC"] },
  { id: "n3", source: "Blockworks", publishedAt: minutesAgo(240), title: "More apps launch on Ethereum as fees stay low", url: null, symbols: ["ETH"] },
  { id: "n4", source: "CoinDesk", publishedAt: minutesAgo(300), title: "What the next Ethereum upgrade means for wallets", url: null, symbols: ["ETH", "WETH"] },
  { id: "n5", source: "The Block", publishedAt: minutesAgo(360), title: "How stablecoins are used for everyday payments", url: null, symbols: ["USDC", "USDT", "DAI"] },
  { id: "n6", source: "Decrypt", publishedAt: minutesAgo(420), title: "Dai savings rate changes: what holders should know", url: null, symbols: ["DAI"] },
  { id: "n7", source: "Blockworks", publishedAt: minutesAgo(540), title: "Tether publishes its latest reserves report", url: null, symbols: ["USDT"] },
  { id: "n8", source: "CoinDesk", publishedAt: minutesAgo(660), title: "WETH or ETH? Why apps still wrap ether", url: null, symbols: ["WETH", "ETH"] },
  { id: "n9", source: "The Defiant", publishedAt: minutesAgo(780), title: "Stablecoin volumes on Ethereum hit a monthly high", url: null, symbols: ["USDC", "USDT", "DAI"] },
  { id: "n10", source: "Decrypt", publishedAt: minutesAgo(900), title: "ETH staking keeps climbing ahead of the upgrade", url: null, symbols: ["ETH"] },
  { id: "n11", source: "The Block", publishedAt: minutesAgo(1080), title: "USDC now supported by more payment apps", url: null, symbols: ["USDC"] },
  { id: "n12", source: "CoinDesk", publishedAt: minutesAgo(1260), title: "Uniswap WETH pools see record liquidity", url: null, symbols: ["WETH"] },
];

/** "45m ago", "2h ago", "1d ago". */
export function timeAgo(at: number, now = Date.now()): string {
  const minutes = Math.max(0, Math.round((now - at) / 60_000));
  if (minutes < 60) return `${minutes}m ago`;
  if (minutes < 60 * 24) return `${Math.round(minutes / 60)}h ago`;
  return `${Math.round(minutes / (60 * 24))}d ago`;
}

// ---------------------------------------------------------------- price history (generated)

export const chartRanges = CHART_RANGES;

/** Points, span (null = since launch) and the change used to shape each range. */
const RANGE_SPEC: Record<ChartRange, { points: number; spanMs: number | null; change: (t: MarketToken) => number | null }> = {
  "1H": { points: 60, spanMs: 3_600_000, change: (t) => t.change["1h"] },
  "1D": { points: 96, spanMs: 86_400_000, change: (t) => t.change["24h"] },
  "1W": { points: 84, spanMs: 7 * 86_400_000, change: (t) => t.change["7d"] },
  "1M": { points: 90, spanMs: 30 * 86_400_000, change: (t) => t.change["30d"] },
  "1Y": { points: 104, spanMs: 365 * 86_400_000, change: (t) => t.change["1y"] },
  All: { points: 120, spanMs: null, change: (t) => (t.change["1y"] ?? 0) * 2.4 },
};

export interface PricePoint {
  t: number;
  price: number;
}

/** Small seeded PRNG so a token's chart looks the same every time. */
function seeded(seed: string) {
  let h = 2166136261;
  for (const c of seed) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return () => {
    h += 0x6d2b79f5;
    let x = h;
    x = Math.imul(x ^ (x >>> 15), x | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * A made-up price history for `range` that ends at today's price and matches the range's % change.
 * Stablecoins wobble within a few hundredths of a cent; ETH and WETH move like a volatile asset.
 */
export function priceHistory(token: MarketToken, range: ChartRange, now = Date.now()): PricePoint[] {
  const spec = RANGE_SPEC[range];
  const span = spec.spanMs ?? token.ageYears * 365 * 86_400_000;
  const n = spec.points;
  const rand = seeded(`${token.symbol}:${range}`);
  const stable = token.stable;
  // Longer ranges wander more (relative to the price); stablecoins stay within hundredths of a cent.
  const VOL: Record<ChartRange, number> = { "1H": 0.0015, "1D": 0.004, "1W": 0.009, "1M": 0.014, "1Y": 0.03, All: 0.05 };
  const vol = stable ? 0.00012 : VOL[range];
  // Random walk, then tilt it so it starts at price / (1 + change) and ends at the price.
  const walk = [0];
  for (let i = 1; i < n; i++) walk.push(walk[i - 1]! + (rand() - 0.5) * 2 * vol);
  const start = token.priceUsd / (1 + (spec.change(token) ?? 0) / 100);
  const end = token.priceUsd;
  const last = walk[n - 1]!;
  return walk.map((w, i) => {
    const f = i / (n - 1);
    const drift = start + (end - start) * f;
    const noise = (w - last * f) * (stable ? 1 : token.priceUsd);
    return { t: now - span + span * f, price: stable ? drift + noise : drift + noise * 0.6 };
  });
}

// ---------------------------------------------------------------- formatting

export function formatPrice(n: number): string {
  if (n >= 1000) return n.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 2 });
  if (n >= 1) return n.toLocaleString("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return n.toLocaleString("en-US", { style: "currency", currency: "USD", maximumSignificantDigits: 4 });
}

/** "$18.2B", "$310M"; "—" when unknown. */
export function formatCompactUsd(n: number | null): string {
  if (n === null) return "—";
  return n.toLocaleString("en-US", { style: "currency", currency: "USD", notation: "compact", maximumFractionDigits: 1 });
}

export function formatPct(n: number | null): string {
  if (n === null) return "—";
  const s = Math.abs(n) < 0.005 ? "0.00" : Math.abs(n) < 1 ? Math.abs(n).toFixed(2) : Math.abs(n).toFixed(1);
  return `${n > 0.004 ? "+" : n < -0.004 ? "−" : ""}${s}%`;
}

export const pctTone = (n: number | null) => (n === null ? "flat" : n > 0.004 ? "up" : n < -0.004 ? "down" : "flat");
