/**
 * Converts between what people type ("10.5 USDC") and what the chain uses (integers in the token's
 * smallest unit: 10.5 USDC = 10500000 because USDC has 6 decimals), and formats fees for display.
 *
 * parseUnits() is strict on purpose: input can come from the AI model, so anything that isn't a
 * plain non-negative decimal number with no more decimals than the token supports is rejected
 * instead of being rounded or guessed.
 */
import { findKnownToken, type ChainConfig } from "../chain/config";
import { decodeUint, normalizeAddress, SELECTORS } from "../chain/encoding";
import { formatUnits } from "../chain/balances";
import { RpcError, type RpcClient } from "../chain/rpc";

/** Native ETH (and WETH) decimals. */
export const ETH_DECIMALS = 18;

/**
 * "10.5" + 6 decimals -> 10500000n. Throws on negatives, signs, exponents, spaces, commas, or more
 * decimal places than `decimals`.
 */
export function parseUnits(value: string, decimals: number): bigint {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 77) throw new Error("Invalid token decimals.");
  const m = /^(0|[1-9][0-9]*)(?:\.([0-9]+))?$/.exec(value);
  if (!m) throw new Error(`'${value}' is not a valid amount (use digits and an optional '.', e.g. 10.5).`);
  const whole = m[1] ?? "0";
  const frac = m[2] ?? "";
  if (frac.length > decimals) throw new Error(`Too many decimal places: this token supports ${decimals}.`);
  return BigInt(whole + frac.padEnd(decimals, "0"));
}

/**
 * A token's decimals: from our curated list, else read on-chain with decimals().
 * Throws if the contract doesn't answer: never guesses, because a wrong guess changes the amount
 * by orders of magnitude.
 */
export async function getTokenDecimals(rpc: RpcClient, chain: ChainConfig, token: string): Promise<number> {
  const address = normalizeAddress(token);
  if (address === chain.weth) return ETH_DECIMALS;
  const known = findKnownToken(chain.chainId, address);
  if (known) return known.decimals;
  let decimals: bigint;
  try {
    decimals = decodeUint(await rpc.request<string>("eth_call", [{ to: address, data: SELECTORS.decimals }, "latest"]));
  } catch (e) {
    if (e instanceof RpcError && !/revert|execution/i.test(e.message)) throw e; // node problem, not a token problem
    throw new Error("Could not read this token's decimals: it may not be an ERC-20 token.");
  }
  if (decimals > 77n) throw new Error("Token reports an invalid number of decimals.");
  return Number(decimals);
}

/**
 * Short display form for a wei amount, e.g. 420000000000000n -> "0.00042 ETH".
 * Cut (not rounded) to `maxFraction` decimals; a tiny non-zero amount shows as "<0.000001 ETH".
 */
export function formatEthDisplay(wei: bigint, maxFraction = 6): string {
  const full = formatUnits(wei, ETH_DECIMALS);
  const [whole, frac = ""] = full.split(".");
  const cut = frac.slice(0, maxFraction).replace(/0+$/, "");
  if (wei > 0n && whole === "0" && cut === "") return `<0.${"0".repeat(maxFraction - 1)}1 ETH`;
  return `${cut ? `${whole}.${cut}` : whole} ETH`;
}
