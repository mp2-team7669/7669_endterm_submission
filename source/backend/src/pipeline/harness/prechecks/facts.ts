/**
 * Shared pure helpers for the step-5 checks: which token, which amount, formatting. No I/O.
 */
import { formatUnits } from "../../../chain/balances";
import { SEPOLIA, TOKEN_LISTS } from "../../../chain/config";
import type { Issue } from "../../../schemas/harness";
import { getToken, NATIVE_ETH } from "../../../swap/aggregator";
import { parseUnits } from "../../../tx/units";
import type { CheckInput, ResolvedAmount } from "./types";

export const issue = (code: string, message: string, slot?: string): Issue => (slot ? { code, message, slot } : { code, message });

export interface TokenFacts {
  symbol: string;
  /** "ETH" for native ether, else the contract address. */
  address: string;
  decimals: number;
  /** The swap list's reference rate (swap/sepolia.json), used the same way swap.prepare uses it. */
  rateUsd: number | null;
}

/** A token on the verified list (swap/sepolia.json + chain/config.ts), by symbol or address. */
export function verifiedToken(symbolOrAddress: string): TokenFacts | null {
  const s = symbolOrAddress.trim();
  const swap = getToken(s);
  if (swap) {
    const native = swap.address === NATIVE_ETH;
    return { symbol: swap.symbol, address: native ? "ETH" : swap.address, decimals: swap.decimals, rateUsd: swap.rate_usd };
  }
  const listed = (TOKEN_LISTS[SEPOLIA] ?? []).find((t) => t.symbol.toLowerCase() === s.toLowerCase() || t.address === s.toLowerCase());
  return listed ? { symbol: listed.symbol, address: listed.address, decimals: listed.decimals, rateUsd: null } : null;
}

/** The slot holding the token being spent. */
export function spentTokenSlot(intent: string): string {
  return intent === "swap_tokens" ? "from_token" : "token";
}

export const isEth = (t: TokenFacts | null): boolean => t?.address === "ETH";

const FIAT_SIGNS: Record<string, string> = { $: "usd", "₹": "inr", "€": "eur", "£": "gbp" };

export type ParsedAmount =
  | { kind: "token"; value: string }
  | { kind: "fiat"; currency: string; amount: string }
  | { kind: "invalid" }
  | { kind: "missing" };

/** The amount slot as typed: "0.01", "1,000", "$50", or "50" with a fiat slot ("50 dollars"). */
export function parseAmount(input: Pick<CheckInput, "slots">): ParsedAmount {
  const raw = input.slots.amount?.value?.trim();
  if (!raw) return { kind: "missing" };
  let t = raw;
  let currency: string | null = null;
  const sign = FIAT_SIGNS[t[0] ?? ""];
  if (sign) {
    currency = sign;
    t = t.slice(1).trim();
  }
  t = t.replace(/(\d),(?=\d{3}(\D|$))/g, "$1");
  if (!/^\d+(\.\d+)?$/.test(t)) return { kind: "invalid" };
  const fiatSlot = input.slots.fiat?.value?.trim().toLowerCase();
  currency ??= fiatSlot || null;
  return currency ? { kind: "fiat", currency, amount: t } : { kind: "token", value: t };
}

/** Rounds a decimal string down to at most `decimals` places. */
function cut(value: string, decimals: number): string {
  const [w, f = ""] = value.split(".");
  const frac = f.slice(0, decimals).replace(/0+$/, "");
  return frac ? `${w}.${frac}` : (w ?? "0");
}

/**
 * The amount in the spent token: as typed, or converted from US dollars at the live price.
 * Null when it can't be worked out (missing, invalid, unverified token, no price, other currency).
 */
export function resolveAmount(input: Pick<CheckInput, "intent" | "slots" | "chain">): ResolvedAmount | null {
  const token = verifiedToken(input.slots[spentTokenSlot(input.intent)]?.value ?? "");
  const a = parseAmount(input);
  if (!token) return null;
  if (a.kind === "token") return { value: a.value, token: token.symbol, fromFiat: null };
  if (a.kind !== "fiat" || a.currency !== "usd") return null;
  const price = input.chain.pricesUsd[token.symbol];
  if (!price || price <= 0) return null;
  const usdRaw = parseUnits(cut(a.amount, 6), 6);
  const priceRaw = parseUnits(cut(price.toFixed(6), 6), 6);
  if (priceRaw === 0n) return null;
  const raw = (usdRaw * 10n ** BigInt(token.decimals)) / priceRaw;
  return { value: cut(formatUnits(raw, token.decimals), Math.min(token.decimals, 8)), token: token.symbol, fromFiat: { currency: "usd", amount: a.amount, priceUsd: price } };
}

/** "about" amounts for messages: 4 decimals at or above 1, 6 below, never a bare 0 for a tiny amount. */
export function formatAbout(raw: bigint, decimals: number): string {
  const full = formatUnits(raw, decimals);
  const [w = "0", f = ""] = full.split(".");
  const keep = w === "0" ? 6 : 4;
  const frac = f.slice(0, keep).replace(/0+$/, "");
  if (raw > 0n && w === "0" && !frac) return `<0.${"0".repeat(keep - 1)}1`;
  return frac ? `${w}.${frac}` : w;
}

export function formatUsd(n: number): string {
  return `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** Units of `value` (a decimal string) in a token's smallest unit; null if it has too many decimals. */
export function toRaw(value: string, decimals: number): bigint | null {
  try {
    return parseUnits(value, decimals);
  } catch {
    return null;
  }
}

/**
 * Same rule as chain/safety.ts classifyTransfer's possible_poisoning (looksLike is private there):
 * two different addresses sharing the first 4 and last 4 hex characters. A test keeps them in step.
 */
export function looksLike(a: string, b: string): boolean {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return x !== y && x.slice(2, 6) === y.slice(2, 6) && x.slice(-4) === y.slice(-4);
}

/** Typical gas units, for the "can you afford it" estimate. The sidecar estimates the exact draft. */
export const GAS_UNITS = {
  ethTransfer: 21_000n,
  /** TODO(tuning): typical ERC-20 transfer; the real draft is estimated by send.prepare. */
  tokenTransfer: 65_000n,
  /** TODO(tuning): extra for an ERC-20 approval before a swap. */
  approval: 50_000n,
} as const;
