/**
 * Follows one transaction from the terminal, without storage (the CLI has no Platform.storage).
 *
 * Reuses the app's pieces: createBlockPoller (one cheap eth_blockNumber per tick, work only on new
 * blocks, retries on RPC errors) and receipts.ts checkStatus (receipt, reorg check, confirmations,
 * replaced/dropped detection, and comparing the mined transaction with the approved one).
 *
 * Outcomes, in the order a transfer normally goes through them:
 *   unknown   no node shows it (yet)
 *   pending   in a mempool, not in a block
 *   included  in a block, receipt status success, fewer than chain.confirmations blocks on top
 *   confirmed success with chain.confirmations (3 on Sepolia) or more
 *   reverted  in a block but failed: the value did not move, the gas fee was still paid
 *   replaced  another transaction with the same nonce was mined instead
 *   dropped   gone from the mempool and never mined
 */
import { createBlockPoller } from "./blockPoller";
import type { ChainConfig } from "./config";
import { fromQuantity, normalizeAddress } from "./encoding";
import { checkStatus, getFinalizedBlock, type NewTrackedTx } from "./receipts";
import type { RpcClient } from "./rpc";
import type { TrackedTx, TxStatus } from "./types";

export type WatchOutcome = "unknown" | "pending" | "included" | "confirmed" | "reverted" | "replaced" | "dropped";

export interface WatchResult {
  outcome: WatchOutcome;
  status: TxStatus;
  /** True when the wait ended because of the timeout, not because the outcome became final. */
  timedOut: boolean;
}

export interface WatchDeps {
  rpc: RpcClient;
  chain: ChainConfig;
  now?: () => number;
}

export interface ReceiptDetails {
  blockNumber: bigint;
  status: "success" | "reverted";
  gasUsed: bigint;
  effectiveGasPrice: bigint;
  /** gasUsed × effectiveGasPrice: what was actually paid, in wei. */
  fee: bigint;
}

/** A TrackedTx held in memory only (same normalisation as receipts.ts trackTransaction, no saving). */
export function trackInMemory(tx: NewTrackedTx, state: "unknown" | "pending", now: number = Date.now()): TrackedTx {
  return {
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
}

/** Builds a TrackedTx from what the RPC knows about a hash, or null if it knows nothing. */
export async function trackedFromHash(rpc: RpcClient, chain: ChainConfig, hash: string, now: number = Date.now()): Promise<TrackedTx | null> {
  const tx = await rpc.request<{ from?: string; to?: string | null; value?: string; input?: string; nonce?: string; maxFeePerGas?: string } | null>(
    "eth_getTransactionByHash",
    [hash],
  );
  if (!tx?.from || !tx.nonce || !tx.value) return null;
  return trackInMemory(
    {
      chainId: chain.chainId,
      txHash: hash,
      from: tx.from,
      to: tx.to ?? "0x0000000000000000000000000000000000000000", // contract creation has no recipient
      value: fromQuantity(tx.value).toString(),
      data: tx.input ?? "0x",
      nonce: fromQuantity(tx.nonce).toString(),
      ...(tx.maxFeePerGas ? { maxFeePerGas: fromQuantity(tx.maxFeePerGas).toString() } : {}),
    },
    "pending",
    now,
  );
}

/** Maps checkStatus' result to the outcome shown to the user. */
export function outcomeOf(status: TxStatus): WatchOutcome {
  if (status.receiptStatus === 0) return "reverted";
  if (status.receiptStatus === 1) return status.isConfirmed ? "confirmed" : "included";
  if (status.state === "replaced" || status.state === "dropped") return status.state;
  if (status.state === "pending") return "pending";
  return "unknown";
}

function isFinalOutcome(o: WatchOutcome): boolean {
  return o === "confirmed" || o === "reverted" || o === "replaced" || o === "dropped";
}

/** One status check at the current head. */
export async function statusNow(deps: WatchDeps, tracked: TrackedTx): Promise<{ tx: TrackedTx; status: TxStatus }> {
  const [head, finalized] = await Promise.all([deps.rpc.request<string>("eth_blockNumber"), getFinalizedBlock(deps.rpc)]);
  return checkStatus(deps, tracked, { latest: fromQuantity(head), finalized });
}

/** Receipt numbers (gas used, effective gas price, actual fee), or null when not mined yet. */
export async function getReceiptDetails(rpc: RpcClient, hash: string): Promise<ReceiptDetails | null> {
  const r = await rpc.request<{ blockNumber?: string; status?: string; gasUsed?: string; effectiveGasPrice?: string } | null>(
    "eth_getTransactionReceipt",
    [hash],
  );
  if (!r?.blockNumber || !r.gasUsed || !r.effectiveGasPrice) return null;
  const gasUsed = fromQuantity(r.gasUsed);
  const effectiveGasPrice = fromQuantity(r.effectiveGasPrice);
  return {
    blockNumber: fromQuantity(r.blockNumber),
    status: r.status === "0x1" ? "success" : "reverted",
    gasUsed,
    effectiveGasPrice,
    fee: gasUsed * effectiveGasPrice,
  };
}

/**
 * Checks now, then on every new block, until the outcome is final or `timeoutMs` passes.
 * Never broadcasts or signs. RPC errors are retried on the next poll; `onChange` is called whenever
 * the outcome or confirmation count changes, and for warnings (e.g. the mined tx differs from the
 * approved one).
 */
export async function watchTransaction(
  deps: WatchDeps,
  tracked: TrackedTx,
  opts: { timeoutMs: number; pollIntervalMs?: number; onChange?: (status: TxStatus, outcome: WatchOutcome) => void },
): Promise<WatchResult> {
  let current = tracked;
  let last: TxStatus = {
    chainId: tracked.chainId,
    txHash: tracked.txHash,
    state: tracked.state,
    receiptStatus: null,
    blockNumber: null,
    confirmations: 0,
    isConfirmed: false,
    warnings: [],
  };
  let lastKey = "";
  const report = (status: TxStatus) => {
    last = status;
    const outcome = outcomeOf(status);
    const key = `${outcome}:${status.confirmations}:${status.blockNumber}`;
    if (key !== lastKey || status.warnings.length) opts.onChange?.(status, outcome);
    lastKey = key;
    return outcome;
  };

  try {
    const first = await statusNow(deps, current);
    current = first.tx;
    if (isFinalOutcome(report(first.status))) return { outcome: outcomeOf(last), status: last, timedOut: false };
  } catch {
    // RPC hiccup: the poller below retries
  }

  return new Promise<WatchResult>((resolve) => {
    let done = false;
    const poller = createBlockPoller(deps.rpc, { intervals: { fast: opts.pollIntervalMs ?? 2_000 } });
    const finish = (timedOut: boolean) => {
      if (done) return;
      done = true;
      poller.stop();
      clearTimeout(timer);
      resolve({ outcome: outcomeOf(last), status: last, timedOut });
    };
    const timer = setTimeout(() => finish(true), opts.timeoutMs);
    poller.onNewBlocks(async (range) => {
      if (done) return;
      const finalized = await getFinalizedBlock(deps.rpc);
      const r = await checkStatus(deps, current, { latest: range.to, finalized });
      current = r.tx;
      if (isFinalOutcome(report(r.status))) finish(false);
    });
    poller.setMode("fast");
    poller.start();
  });
}
