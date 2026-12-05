/**
 * zod schemas for the gas-estimate endpoint (tx/estimate.ts): what callers may send in, and what
 * they get back.
 *
 * Callers include the AI model, so the input is strict: unknown fields are rejected, addresses
 * must be valid, and amounts are plain decimal strings in HUMAN units ("10.5" = 10.5 USDC), which
 * the endpoint converts using the token's decimals. The model never supplies gas values, `data`,
 * or a swap recipient.
 */
import { z } from "zod";
import { Address, ChainId, FeeEstimate, TxRequest, UintString } from "../chain/types";

/** Human amount: digits with an optional decimal part, no sign/exponent/commas. */
export const HumanAmount = z
  .string()
  .max(80)
  .regex(/^(0|[1-9][0-9]*)(\.[0-9]+)?$/, "expected a plain amount like 10 or 10.5");
export type HumanAmount = z.infer<typeof HumanAmount>;

export const FeeSpeedSchema = z.enum(["slow", "normal", "fast"]);

/** Every transaction type the endpoint understands. */
export const EstimateAction = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("send_eth"), to: Address, amount: HumanAmount }),
  z.strictObject({ type: z.literal("send_token"), token: Address, to: Address, amount: HumanAmount }),
  /** amount "0" = revoke the approval. */
  z.strictObject({ type: z.literal("approve"), token: Address, spender: Address, amount: HumanAmount }),
  z.strictObject({ type: z.literal("wrap_eth"), amount: HumanAmount }),
  z.strictObject({
    type: z.literal("swap"),
    tokenIn: Address,
    tokenOut: Address,
    amountIn: HumanAmount,
    /** Least the user accepts back, in tokenOut units. Must come from a quote: "0" is refused. */
    minAmountOut: HumanAmount,
    fee: z.number().int().optional(),
    payWithEth: z.boolean().optional(),
  }),
  // TODO(speed-up): "speed_up" and "cancel" (re-send a stuck tx with the same nonce and a higher fee,
  // or replace it with 0 ETH to yourself) are accepted here so callers get a clear UNSUPPORTED
  // answer. Building and estimating them is not implemented yet: needs the stuck tx's nonce and old
  // fees from chain/receipts + cache, and a new case in tx/build.ts.
  z.strictObject({ type: z.literal("speed_up"), txHash: z.string() }),
  z.strictObject({ type: z.literal("cancel"), txHash: z.string() }),
]);
export type EstimateAction = z.infer<typeof EstimateAction>;

/** Input of estimateGas(). */
export const EstimateRequest = z.strictObject({
  /** Wallet name/id (resolved through Platform.wallet) or an address. */
  account: z.string().min(1).max(128),
  /** CAIP-2 chain id; defaults to the app's default chain (Sepolia for now). */
  chainId: ChainId.optional(),
  speed: FeeSpeedSchema.optional(),
  action: EstimateAction,
});
export type EstimateRequest = z.infer<typeof EstimateRequest>;

export const EstimateErrorCode = z.enum([
  "INVALID_INPUT", // request didn't pass validation, or the action can't be built as asked
  "UNSUPPORTED", // chain or action type not supported (yet)
  "INSUFFICIENT_TOKEN", // token balance below the amount
  "INSUFFICIENT_ETH", // ETH balance below the ETH amount being sent (before fees)
  "WOULD_FAIL", // the node executed the tx and it reverted
  "RPC_ERROR", // node unreachable, wrong chain, or bad response
]);
export type EstimateErrorCode = z.infer<typeof EstimateErrorCode>;

/** One transaction the user would sign. Swaps may need an "approve" step first. */
export const EstimateStep = z.object({
  label: z.enum(["send", "approve", "wrap", "swap"]),
  tx: TxRequest,
  fee: FeeEstimate,
  /** True when the gas units are a typical value, not a real estimate (swap before its approval is mined). */
  approximate: z.boolean(),
});
export type EstimateStep = z.infer<typeof EstimateStep>;

/** Output of estimateGas(). All `total` amounts are wei strings; `display` is ready to show. */
export const EstimateResult = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    chainId: ChainId,
    account: Address,
    speed: FeeSpeedSchema,
    steps: z.array(EstimateStep).min(1),
    total: z.object({
      expectedFee: UintString,
      maxFee: UintString,
      /** maxFee + any ETH being sent: use this for spending limits and "can afford?" checks. */
      maxTotalCost: UintString,
    }),
    display: z.object({ expectedFee: z.string(), maxFee: z.string(), maxTotalCost: z.string() }),
    blockNumber: UintString,
    warnings: z.array(z.string()),
  }),
  z.object({
    ok: z.literal(false),
    code: EstimateErrorCode,
    message: z.string(),
    /** Validation details for INVALID_INPUT. */
    issues: z.array(z.string()).optional(),
  }),
]);
export type EstimateResult = z.infer<typeof EstimateResult>;
