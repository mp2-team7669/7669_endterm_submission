/**
 * Turns an action ("send 10 USDC to X", "swap", ...) into an UNSIGNED transaction:
 * { from, to, value, data }.
 *
 * Every transaction is just those four fields; only how they're filled differs per action. The
 * result goes to tx/fee.ts for a gas estimate, then to the approval screen, and only after the user
 * approves, to signing (Platform.signing, which re-decodes `data` itself and never trusts us).
 *
 * The AI model never writes `data` or gas values. It proposes an action with plain fields (token,
 * recipient, amount) and this file builds the bytes.
 */
import type { ChainConfig } from "../chain/config";
import { decodeUint, encodeCall, normalizeAddress, padAddress, padUint, SELECTORS } from "../chain/encoding";
import type { RpcClient } from "../chain/rpc";
import { TxRequest } from "../chain/types";

/**
 * Everything we can build today. Amounts are integers in the token's smallest unit (wei for ETH).
 *
 * TODO(speed-up): add "speed_up" (same tx, same nonce, higher maxFeePerGas/tip; at least +10% on
 * both or nodes reject it) and "cancel" (0 ETH to yourself, same nonce, higher fee). Both need the
 * stuck tx's nonce and old fees from chain/receipts (TrackedTx), and the new hash must be tracked
 * with trackTransaction() so the old one becomes "replaced". tx/schemas.ts already accepts these
 * types and tx/estimate.ts answers UNSUPPORTED until this exists.
 */
export type TxAction =
  | { type: "send_eth"; from: string; to: string; amount: bigint }
  | { type: "send_token"; from: string; token: string; to: string; amount: bigint }
  /** amount 0 revokes an approval. */
  | { type: "approve"; from: string; token: string; spender: string; amount: bigint }
  | { type: "wrap_eth"; from: string; amount: bigint }
  | {
      type: "swap";
      from: string;
      tokenIn: string;
      tokenOut: string;
      amountIn: bigint;
      /** Least the user accepts back (slippage protection). Must come from a quote, never 0. */
      minAmountOut: bigint;
      /** Uniswap V3 pool fee tier in hundredths of a bip: 500, 3000 (default) or 10000. */
      fee?: number;
      /** Pay with native ETH (tokenIn must be the chain's WETH). */
      payWithEth?: boolean;
    };

/** Throws unless the amount is > 0 (or >= 0 when zero is allowed). */
function requireAmount(amount: bigint, allowZero = false) {
  if (amount < 0n || (!allowZero && amount === 0n)) throw new Error("Amount must be greater than zero.");
}

/** Builds the unsigned transaction for an action, validated with the TxRequest schema. */
export function buildTx(chain: ChainConfig, action: TxAction): TxRequest {
  const from = normalizeAddress(action.from);
  let tx: TxRequest;

  switch (action.type) {
    case "send_eth":
      requireAmount(action.amount);
      tx = { from, to: normalizeAddress(action.to), value: action.amount.toString(), data: "0x" };
      break;

    case "send_token":
      requireAmount(action.amount);
      tx = {
        from,
        to: normalizeAddress(action.token),
        value: "0",
        data: encodeCall(SELECTORS.transfer, [padAddress(action.to), padUint(action.amount)]),
      };
      break;

    case "approve":
      requireAmount(action.amount, true);
      tx = {
        from,
        to: normalizeAddress(action.token),
        value: "0",
        data: encodeCall(SELECTORS.approve, [padAddress(action.spender), padUint(action.amount)]),
      };
      break;

    case "wrap_eth":
      requireAmount(action.amount);
      tx = { from, to: chain.weth, value: action.amount.toString(), data: SELECTORS.deposit };
      break;

    case "swap": {
      requireAmount(action.amountIn);
      // TODO(swap): minAmountOut must come from a price quote (Uniswap QuoterV2 or similar) minus
      // the user's slippage setting. Refusing 0 here stops "swap at any price" transactions.
      if (action.minAmountOut <= 0n) throw new Error("Swap needs a minimum amount out (from a quote).");
      const tokenIn = normalizeAddress(action.tokenIn);
      if (action.payWithEth && tokenIn !== chain.weth) throw new Error("To pay with ETH, tokenIn must be WETH.");
      const fee = action.fee ?? 3000;
      if (![100, 500, 3000, 10000].includes(fee)) throw new Error("Unsupported pool fee tier.");
      // exactInputSingle((tokenIn, tokenOut, fee, recipient, amountIn, amountOutMinimum, sqrtPriceLimitX96))
      // All fields are static, so the tuple is encoded inline.
      // TODO(swap): receiving native ETH needs multicall(exactInputSingle + unwrapWETH9); today the
      // user receives WETH. Multi-hop routes (exactInput with a path) are not supported yet.
      tx = {
        from,
        to: chain.swapRouter,
        value: action.payWithEth ? action.amountIn.toString() : "0",
        data: encodeCall(SELECTORS.exactInputSingle, [
          padAddress(tokenIn),
          padAddress(action.tokenOut),
          padUint(BigInt(fee)),
          padAddress(from), // recipient is always the sender: never a model-chosen address
          padUint(action.amountIn),
          padUint(action.minAmountOut),
          padUint(0n), // no price limit
        ]),
      };
      break;
    }
  }
  return TxRequest.parse(tx);
}

/**
 * Checks whether `spender` (e.g. the swap router) may already move `amount` of `token` for
 * `owner`. If not, an approve transaction must be built, approved and mined first. Until then,
 * eth_estimateGas on the swap itself fails.
 */
export async function needsApproval(
  rpc: RpcClient,
  token: string,
  owner: string,
  spender: string,
  amount: bigint,
): Promise<{ needed: boolean; allowance: bigint }> {
  const data = encodeCall(SELECTORS.allowance, [padAddress(owner), padAddress(spender)]);
  const result = await rpc.request<string>("eth_call", [{ to: normalizeAddress(token), data }, "latest"]);
  if (result === "0x") throw new Error("Token returned no allowance: not a standard ERC-20.");
  const allowance = decodeUint(result);
  return { needed: allowance < amount, allowance };
}
