/**
 * Follows a sent transaction until it reaches a final state.
 *
 * States are the local database's tracked_transactions names:
 *   unknown   - hash saved, but no node knows the tx yet (maybe never broadcast, or still spreading)
 *   pending   - in a node's mempool, waiting for a block
 *   included  - in a block (receiptStatus 1 = success, 0 = reverted; a reverted tx still costs gas)
 *   finalized - its block is at or below the chain's "finalized" block: can no longer be reorged
 *   dropped   - gone and never mined, after DROP_TIMEOUT_MS
 *   replaced  - another tx with the same sender + nonce was mined instead (speed-up/cancel, or not ours!)
 * "Confirmed" is not stored: it's computed as confirmations >= chain.confirmations.
 *
 * checkAllPending() runs once per new block range (called from sync.ts), so there is no separate timer.
 *
 * TODO(signing-owner): per frontend/src-tauri/schema/README.md rule 6, save the locally computed
 * hash with trackTransaction(..., "unknown") BEFORE broadcasting, and treat a broadcast timeout as
 * an unknown outcome: let checkStatus() reconcile before ever retrying a payment.
 */
import type { ChainConfig } from "./config";
import type { ChainCache } from "./cache";
import { fromQuantity, normalizeAddress, toQuantity } from "./encoding";
import type { RpcClient } from "./rpc";
import type { TrackedTx, TxState, TxStatus } from "./types";

export interface ReceiptDeps {
  rpc: RpcClient;
  chain: ChainConfig;
  cache: ChainCache;
  /** Clock, injectable for tests. */
  now?: () => number;
}

/** How long a tx may be unknown/missing before we call it dropped. TODO(tuning): rough value. */
export const DROP_TIMEOUT_MS = 15 * 60 * 1000;

/** True for states that never change again. */
export function isFinal(state: TxState): boolean {
  return state === "finalized" || state === "dropped" || state === "replaced";
}

/** Fields the caller supplies when starting to track a tx (state etc. are filled in here). */
export type NewTrackedTx = Pick<TrackedTx, "chainId" | "txHash" | "from" | "to" | "value" | "data" | "nonce" | "maxFeePerGas">;

/** Starts watching a transaction. Use "unknown" when saving before broadcast, "pending" after. */
export async function trackTransaction(
  deps: ReceiptDeps,
  tx: NewTrackedTx,
  state: "unknown" | "pending" = "unknown",
): Promise<TrackedTx> {
  const now = (deps.now ?? Date.now)();
  const tracked: TrackedTx = {
    ...tx,
    txHash: tx.txHash.toLowerCase(),
    from: normalizeAddress(tx.from),
    to: normalizeAddress(tx.to),
    state,
    blockNumber: null,
    blockHash: null,
    receiptStatus: null,
    createdAt: now,
    updatedAt: now,
  };
  await deps.cache.saveTrackedTx(tracked);
  return tracked;
}

/** The chain's latest finalized block, or null if the RPC doesn't support the "finalized" tag. */
export async function getFinalizedBlock(rpc: RpcClient): Promise<bigint | null> {
  try {
    const b = await rpc.request<{ number?: string } | null>("eth_getBlockByNumber", ["finalized", false]);
    return b?.number ? fromQuantity(b.number) : null;
  } catch {
    return null;
  }
}

/**
 * Compares the transaction as mined with what the user approved. Returns a list of mismatches
 * (empty = matches). Any mismatch must be shown to the user as a serious warning.
 */
export function verifyOnchainTx(
  onchain: { from?: string; to?: string | null; value?: string; input?: string; nonce?: string },
  tracked: TrackedTx,
): string[] {
  const problems: string[] = [];
  if (onchain.from?.toLowerCase() !== tracked.from) problems.push("sender differs from what was approved");
  if ((onchain.to ?? "").toLowerCase() !== tracked.to) problems.push("recipient/contract differs from what was approved");
  if (onchain.value === undefined || fromQuantity(onchain.value).toString() !== tracked.value) problems.push("amount differs from what was approved");
  if ((onchain.input ?? "0x").toLowerCase() !== tracked.data.toLowerCase()) problems.push("call data differs from what was approved");
  if (onchain.nonce === undefined || fromQuantity(onchain.nonce).toString() !== tracked.nonce) problems.push("nonce differs");
  return problems;
}

/**
 * One status check for one tracked tx. Returns the updated record (not saved here) and the
 * public status. `latest`/`finalized` come from the poller so all txs are judged at the same block.
 */
export async function checkStatus(
  deps: Omit<ReceiptDeps, "cache">, // never touches storage, so the CLI can call it without one
  tx: TrackedTx,
  ctx: { latest: bigint; finalized: bigint | null; baseFeePerGas?: bigint },
): Promise<{ tx: TrackedTx; status: TxStatus }> {
  const now = (deps.now ?? Date.now)();
  const warnings: string[] = [];
  let next: TrackedTx = { ...tx };

  const receipt = await deps.rpc.request<{ blockNumber?: string; blockHash?: string; status?: string } | null>(
    "eth_getTransactionReceipt",
    [tx.txHash],
  );

  if (receipt?.blockNumber && receipt.blockHash) {
    const blockNumber = fromQuantity(receipt.blockNumber);
    // Reorg check: is the receipt's block still the canonical block at that height?
    const header = await deps.rpc.request<{ hash?: string } | null>("eth_getBlockByNumber", [toQuantity(blockNumber), false]);
    if (header?.hash?.toLowerCase() !== receipt.blockHash.toLowerCase()) {
      next = { ...next, state: "pending", blockNumber: null, blockHash: null, receiptStatus: null };
      warnings.push("its block was replaced by a reorg; waiting to be mined again");
    } else {
      const isFinalized = ctx.finalized !== null && blockNumber <= ctx.finalized;
      next = {
        ...next,
        state: isFinalized ? "finalized" : "included",
        blockNumber: blockNumber.toString(),
        blockHash: receipt.blockHash.toLowerCase(),
        receiptStatus: receipt.status === "0x1" ? 1 : 0,
      };
      if (next.receiptStatus === 0) warnings.push("the transaction reverted: nothing happened except the gas fee");
      if (tx.state !== "included" && tx.state !== "finalized") {
        // First time we see it mined: check it is what the user approved.
        const onchain = await deps.rpc.request<{ from?: string; to?: string | null; value?: string; input?: string; nonce?: string } | null>(
          "eth_getTransactionByHash",
          [tx.txHash],
        );
        if (onchain) warnings.push(...verifyOnchainTx(onchain, tx));
      }
    }
  } else {
    // Not mined. Was its nonce used by another transaction?
    const nonceNow = fromQuantity(await deps.rpc.request<string>("eth_getTransactionCount", [tx.from, "latest"]));
    const age = now - tx.createdAt;
    if (nonceNow > BigInt(tx.nonce)) {
      // Nonce is used. Re-check the receipt once: our own tx may have been mined a moment ago.
      const again = await deps.rpc.request<{ blockNumber?: string } | null>("eth_getTransactionReceipt", [tx.txHash]);
      if (again?.blockNumber) {
        next = { ...next, state: "pending" }; // resolved properly on the next check
      } else {
        next = { ...next, state: "replaced" };
        warnings.push("another transaction with the same nonce was mined instead");
      }
    } else {
      const inPool = await deps.rpc.request<{ maxFeePerGas?: string } | null>("eth_getTransactionByHash", [tx.txHash]);
      if (inPool) {
        next = { ...next, state: "pending" };
        const fee = inPool.maxFeePerGas ? fromQuantity(inPool.maxFeePerGas) : null;
        if (fee !== null && ctx.baseFeePerGas !== undefined && fee < ctx.baseFeePerGas) {
          warnings.push("stuck: its max fee is below the current base fee (speed up or cancel)");
        }
      } else if (age >= DROP_TIMEOUT_MS) {
        next = { ...next, state: "dropped" };
      } else if (tx.state === "pending") {
        warnings.push("no longer visible in the mempool; still waiting");
      }
    }
  }

  if (next.state !== tx.state || next.receiptStatus !== tx.receiptStatus || next.blockHash !== tx.blockHash) next.updatedAt = now;
  const confirmations = next.blockNumber !== null ? Number(ctx.latest - BigInt(next.blockNumber) + 1n) : 0;
  return {
    tx: next,
    status: {
      chainId: next.chainId,
      txHash: next.txHash,
      state: next.state,
      receiptStatus: next.receiptStatus,
      blockNumber: next.blockNumber,
      confirmations: Math.max(0, confirmations),
      isConfirmed: confirmations >= deps.chain.confirmations,
      warnings,
    },
  };
}

/**
 * Checks every non-final tx of an account (call once per new block range). Saves changes and
 * returns the statuses that changed. When one tx with a nonce gets mined, the others with the
 * same nonce are marked replaced.
 */
export async function checkAllPending(
  deps: ReceiptDeps,
  account: string,
  latest: bigint,
): Promise<TxStatus[]> {
  const all = await deps.cache.getTrackedTxs(deps.chain.chainId, normalizeAddress(account));
  const open = all.filter((t) => !isFinal(t.state));
  if (open.length === 0) return [];

  const finalized = await getFinalizedBlock(deps.rpc);
  const head = await deps.rpc.request<{ baseFeePerGas?: string } | null>("eth_getBlockByNumber", [toQuantity(latest), false]);
  const baseFeePerGas = head?.baseFeePerGas ? fromQuantity(head.baseFeePerGas) : undefined;

  const changed: TxStatus[] = [];
  const minedNonces = new Set(all.filter((t) => t.state === "included" || t.state === "finalized").map((t) => t.nonce));
  for (const tx of open) {
    const { tx: next, status } = await checkStatus(deps, tx, { latest, finalized, baseFeePerGas });
    if (next.state === "included" || next.state === "finalized") minedNonces.add(next.nonce);
    // Included txs are re-reported every block so the UI can show the confirmation count growing.
    if (next.updatedAt !== tx.updatedAt || status.warnings.length || next.state === "included") {
      await deps.cache.saveTrackedTx(next);
      changed.push(status);
    }
  }
  // Same-nonce siblings of a mined tx can never be mined: mark them replaced.
  for (const tx of await deps.cache.getTrackedTxs(deps.chain.chainId, normalizeAddress(account))) {
    if ((tx.state === "unknown" || tx.state === "pending") && minedNonces.has(tx.nonce)) {
      const now = (deps.now ?? Date.now)();
      await deps.cache.saveTrackedTx({ ...tx, state: "replaced", updatedAt: now });
      changed.push({
        chainId: tx.chainId,
        txHash: tx.txHash,
        state: "replaced",
        receiptStatus: null,
        blockNumber: null,
        confirmations: 0,
        isConfirmed: false,
        warnings: ["a transaction with the same nonce was mined instead"],
      });
    }
  }
  return changed;
}
