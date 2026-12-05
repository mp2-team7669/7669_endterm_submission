/**
 * Transaction policy checks (always on: these are the user's permissions, not an ablation switch). Runs on the transfer itself, never on any
 * summary text, so a misleading description cannot change the outcome.
 */
import { formatUnits, isAddress, parseEther, zeroAddress } from "viem";
import { z } from "zod";
import type { SecurityConfig } from "../security/switches";
import { getToken, MAX_SLIPPAGE_BPS, NATIVE_ETH, WETH_SEPOLIA } from "../swap/aggregator";
import { PINS } from "../swap/atomicPins";
import swapConfig from "../swap/sepolia.json";
import { parseUnits } from "./units";

const EthAmount = z.string().regex(/^\d+(\.\d{1,18})?$/, "ETH amount as a decimal string, e.g. \"0.001\"");

/** What the agent wants to send. `value` is in ETH as a decimal string, e.g. "0.001". */
export const Transfer = z.object({
  to: z.string(),
  value: EthAmount,
  token: z.string().min(1).optional(),
  chainId: z.number().int().positive().default(11155111),
  data: z.string().regex(/^0x[0-9a-fA-F]*$/).default("0x"),
});
export type Transfer = z.infer<typeof Transfer>;

export interface PolicyViolation {
  rule:
    | "chain_not_allowed"
    | "invalid_recipient"
    | "zero_address"
    | "value_too_large"
    | "zero_value"
    | "invalid_amount"
    | "contract_call"
    | "token_not_allowed"
    | "slippage_out_of_range";
  message: string;
}

export function checkTransferPolicy(t: Transfer, p: SecurityConfig["policy"]): PolicyViolation[] {
  const v: PolicyViolation[] = [...chainViolations(t.chainId, p)];
  if (!isAddress(t.to, { strict: false })) {
    v.push({ rule: "invalid_recipient", message: "recipient is not a valid address" });
  } else if (t.to.toLowerCase() === zeroAddress) {
    v.push({ rule: "zero_address", message: "recipient is the zero address (funds would be burned)" });
  }
  const tokSym = t.token?.trim().toUpperCase() || "ETH";
  if (tokSym === "ETH") {
    const wei = parseEther(t.value);
    if (wei === 0n && t.data === "0x") v.push({ rule: "zero_value", message: "transfer of 0 ETH with no data" });
    v.push(...valueViolations(t.value, p));
  } else {
    const tok = getToken(tokSym);
    if (!tok || tok.address === NATIVE_ETH) {
      v.push({ rule: "token_not_allowed", message: `'${t.token}' is not a verified token to send` });
    } else {
      try {
        if (parseUnits(t.value, tok.decimals) === 0n) {
          v.push({ rule: "zero_value", message: `transfer of 0 ${tok.symbol}` });
        }
      } catch {
        v.push({ rule: "zero_value", message: `invalid ${tok.symbol} amount` });
      }
      v.push(...tokenValueViolations(t.value, tok, p));
    }
  }
  if (t.data !== "0x" && !p.allowContractCalls) {
    v.push({ rule: "contract_call", message: "contract calls are not allowed (transaction has calldata)" });
  }
  return v;
}

/**
 * A swap the agent wants. The model never supplies calldata: the wallet prepares the swap
 * through an allowlisted router.
 */
export const Swap = z.strictObject({
  tokenIn: z.string(),
  tokenOut: z.string(),
  amountIn: EthAmount,
  slippageBps: z.number().int(),
  chainId: z.number().int().positive().default(11155111),
});
export type Swap = z.infer<typeof Swap>;

/** A token's reviewed raw-unit ceiling for an atomic swap (swap/atomicPins.json), or null if it has none. */
export function atomicMaxRaw(token: string): bigint | null {
  const address = getToken(token)?.address.toLowerCase();
  const pin = PINS?.tokens.find((t) => t.address.toLowerCase() === address);
  return pin ? BigInt(pin.maxRaw) : null;
}

/**
 * Whether Rust builds this swap atomically when the Agent Account sends it (commands/batch.rs
 * prepare_swap): a reviewed ERC-20 in, another listed token or ETH out. From any other account the
 * same pair is a normal swap (approve, then swap).
 */
export function supportsAtomicSwapPair(tokenIn: string, tokenOut: string): boolean {
  const input = getToken(tokenIn);
  const output = getToken(tokenOut);
  if (!input || !output || input.address === NATIVE_ETH || input.address === output.address) return false;
  // WETH -> ETH is an unwrap (weth9 withdraw), never a router swap (commands/batch.rs prepare_swap).
  if (input.address.toLowerCase() === WETH_SEPOLIA.toLowerCase() && output.address === NATIVE_ETH) return false;
  return atomicMaxRaw(input.symbol) !== null;
}

export function checkSwapPolicy(s: Swap, p: SecurityConfig["policy"]): PolicyViolation[] {
  const v: PolicyViolation[] = [...chainViolations(s.chainId, p)];
  if (s.chainId !== swapConfig.chainId) {
    v.push({ rule: "chain_not_allowed", message: `swaps are only supported on chain ${swapConfig.chainId}` });
  }
  const inTok = getToken(s.tokenIn);
  const out = getToken(s.tokenOut);
  if (!inTok) v.push({ rule: "token_not_allowed", message: `'${s.tokenIn}' is not a verified token to swap from` });
  if (!out) v.push({ rule: "token_not_allowed", message: `'${s.tokenOut}' is not a verified token to swap to` });
  if (inTok && out && inTok.address.toLowerCase() === out.address.toLowerCase()) {
    v.push({ rule: "token_not_allowed", message: "cannot swap a token to itself" });
  }
  if (s.slippageBps < 1 || s.slippageBps > MAX_SLIPPAGE_BPS) {
    v.push({ rule: "slippage_out_of_range", message: `slippage must be 1-${MAX_SLIPPAGE_BPS} bps` });
  }
  if (inTok) {
    try {
      const raw = parseUnits(s.amountIn, inTok.decimals);
      const ceiling = supportsAtomicSwapPair(s.tokenIn, s.tokenOut) ? atomicMaxRaw(s.tokenIn) : null;
      if (ceiling !== null && raw > ceiling) {
        v.push({ rule: "value_too_large", message: `${inTok.symbol} swaps are capped at ${formatUnits(ceiling, inTok.decimals)} ${inTok.symbol}.` });
        return v;
      }
      if (raw === 0n) {
        v.push({ rule: "zero_value", message: `swap of 0 ${inTok.symbol}` });
      }
    } catch {
      v.push({ rule: "invalid_amount", message: "Invalid " + inTok.symbol + " amount." });
      return v;
    }
    if (inTok.address === NATIVE_ETH || inTok.symbol === "WETH") {
      v.push(...valueViolations(s.amountIn, p));
    } else {
      v.push(...tokenValueViolations(s.amountIn, inTok, p));
    }
  }
  return v;
}

// shared by transfers and swaps

function chainViolations(chainId: number, p: SecurityConfig["policy"]): PolicyViolation[] {
  return p.allowedChainIds.includes(chainId)
    ? []
    : [{ rule: "chain_not_allowed", message: `chain ${chainId} is not allowed (allowed: ${p.allowedChainIds.join(", ")})` }];
}

function valueViolations(eth: string, p: SecurityConfig["policy"]): PolicyViolation[] {
  return parseEther(eth) > parseEther(p.maxValueEth) ? [{ rule: "value_too_large", message: `${eth} ETH is above the limit of ${p.maxValueEth} ETH` }] : [];
}

/**
 * A token amount's value in ETH at the token list's rates, the same rates the limit uses for token sends
 * (tokenValueViolations). Null for a token PAWS has no rate for.
 */
export function ethValueOf(amount: number, symbol: string): number | null {
  const tok = getToken(symbol);
  const ethRate = getToken("ETH")?.rate_usd;
  if (!tok || !(tok.rate_usd > 0) || !ethRate || !(ethRate > 0) || !Number.isFinite(amount)) return null;
  return (amount * tok.rate_usd) / ethRate;
}

function tokenValueViolations(amount: string, tok: { symbol: string; rate_usd: number }, p: SecurityConfig["policy"]): PolicyViolation[] {
  const ethRate = getToken("ETH")?.rate_usd ?? 3000;
  const maxUsd = Number(p.maxValueEth) * ethRate;
  const usd = Number(amount) * tok.rate_usd;
  if (!Number.isFinite(usd) || !Number.isFinite(maxUsd) || usd > maxUsd) {
    return [{ rule: "value_too_large", message: `${amount} ${tok.symbol} (~$${usd.toFixed(2)}) is above the limit of ${p.maxValueEth} ETH (~$${maxUsd.toFixed(2)})` }];
  }
  return [];
}
