/**
 * Estimates what a transaction will cost in gas, for ANY transaction (send, approve, swap, ...).
 *
 *   fee = gas units × price per gas,   price per gas = base fee (set by the network) + tip
 *
 * Steps: pin one block so all numbers come from the same moment; ask the node how many gas units
 * the tx needs (eth_estimateGas actually executes it, so it also fails when the tx would fail);
 * add a safety buffer; pick a tip for the chosen speed; compute the expected fee and the worst-case
 * max fee; check the sender has enough ETH for fee + amount.
 *
 * Everything here is a free RPC read. The wallet core signs after approval.
 * Re-run right before signing: fees change every block.
 */
import { fromQuantity, normalizeAddress, toQuantity } from "../chain/encoding";
import type { RpcClient } from "../chain/rpc";
import type { FeeEstimate, TxRequest } from "../chain/types";

export type FeeSpeed = "slow" | "normal" | "fast";

export type FeeResult = { ok: true; estimate: FeeEstimate } | { ok: false; reason: string };

/** Tip multipliers per speed, as percent of the node's suggested tip. TODO(tuning): rough values. */
const SPEED_PERCENT: Record<FeeSpeed, bigint> = { slow: 80n, normal: 100n, fast: 150n };
/** Extra gas on top of the estimate so the tx doesn't run out. TODO(tuning): rough value. */
const DEFAULT_BUFFER_PERCENT = 20n;
/** Tip used when the RPC doesn't support eth_maxPriorityFeePerGas (1.5 gwei). TODO(rpc-owner): rough. */
const FALLBACK_TIP = 1_500_000_000n;
/** A plain ETH transfer to a non-contract address always uses exactly this much gas. */
const PLAIN_TRANSFER_GAS = 21_000n;
/**
 * Typical gas units of a Uniswap V3 single-pool swap. Used only when a swap can't be estimated yet
 * because its token approval isn't mined (eth_estimateGas would fail). TODO(tuning): rough value;
 * re-estimate the real swap once the approval is mined, before signing.
 */
export const APPROX_SWAP_GAS = 180_000n;

/** Estimates the fee for an unsigned transaction. Returns ok:false with the reason if it would fail. */
export async function estimateFee(
  rpc: RpcClient,
  tx: TxRequest,
  speed: FeeSpeed = "normal",
  opts: {
    bufferPercent?: bigint;
    /** Skip eth_estimateGas and use these gas units instead (marks the result as approximate). */
    gasUnitsOverride?: bigint;
  } = {},
): Promise<FeeResult> {
  const warnings: string[] = [];
  const from = normalizeAddress(tx.from);
  const to = normalizeAddress(tx.to);
  const value = BigInt(tx.value);

  // 1. Pin one block
  const block = await rpc.request<{ number?: string; baseFeePerGas?: string } | null>("eth_getBlockByNumber", ["latest", false]);
  if (!block?.number) return { ok: false, reason: "RPC returned no latest block." };
  if (!block.baseFeePerGas) return { ok: false, reason: "This chain has no EIP-1559 base fee; not supported." };
  const blockNumber = fromQuantity(block.number);
  const baseFee = fromQuantity(block.baseFeePerGas);
  const tag = toQuantity(blockNumber);

  // 2. Gas units (plain ETH to a normal address is always 21,000)
  let gasUnits: bigint;
  let gasLimit: bigint;
  const code = tx.data === "0x" && opts.gasUnitsOverride === undefined ? await rpc.request<string>("eth_getCode", [to, tag]) : null;
  if (opts.gasUnitsOverride !== undefined) {
    gasUnits = opts.gasUnitsOverride;
    gasLimit = gasUnits + (gasUnits * (opts.bufferPercent ?? DEFAULT_BUFFER_PERCENT)) / 100n;
    warnings.push("gas is an approximate typical value, not an estimate of this exact transaction");
  } else if (code === "0x") {
    gasUnits = PLAIN_TRANSFER_GAS;
    gasLimit = PLAIN_TRANSFER_GAS;
  } else {
    try {
      gasUnits = fromQuantity(
        await rpc.request<string>("eth_estimateGas", [{ from, to, value: toQuantity(value), data: tx.data }]),
      );
    } catch (e) {
      // The node executed the tx and it failed: it would fail for real too. Never let it be signed.
      return { ok: false, reason: `Transaction would fail: ${e instanceof Error ? e.message : String(e)}` };
    }
    gasLimit = gasUnits + (gasUnits * (opts.bufferPercent ?? DEFAULT_BUFFER_PERCENT)) / 100n;
  }

  // 3. Price per gas
  let suggestedTip: bigint;
  try {
    suggestedTip = fromQuantity(await rpc.request<string>("eth_maxPriorityFeePerGas"));
  } catch {
    suggestedTip = FALLBACK_TIP;
    warnings.push("RPC gave no tip suggestion; used a default");
  }
  const tip = (suggestedTip * SPEED_PERCENT[speed]) / 100n;
  const maxFeePerGas = 2n * baseFee + tip; // survives a few blocks of base-fee rises

  // 4. Cost
  const expectedFee = gasUnits * (baseFee + tip);
  const maxFee = gasLimit * maxFeePerGas;

  // 5. Can the sender afford it? (fee is always paid in ETH, even when sending tokens)
  const ethBalance = fromQuantity(await rpc.request<string>("eth_getBalance", [from, tag]));
  if (ethBalance < maxFee + value) warnings.push("not enough ETH for the amount plus the maximum gas fee");

  return {
    ok: true,
    estimate: {
      gasUnits: gasUnits.toString(),
      gasLimit: gasLimit.toString(),
      baseFeePerGas: baseFee.toString(),
      maxPriorityFeePerGas: tip.toString(),
      maxFeePerGas: maxFeePerGas.toString(),
      expectedFee: expectedFee.toString(),
      maxFee: maxFee.toString(),
      blockNumber: blockNumber.toString(),
      warnings,
    },
  };
}
