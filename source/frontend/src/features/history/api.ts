/**
 * Transaction history from the encrypted local database:
 *   - `tracked_transactions` (Rust list_tracked_transactions): hash, nonce, status, block, times.
 *     Saved before every broadcast, by this app's Send / Swap and by the scheduler.
 *   - the details the table doesn't hold (amount, token, recipient, who started it), saved by
 *     features/actions under one key-value entry per transaction (`history.tx:<chain>:<hash>`). Rows
 *     without one (scheduled payments, or a details save that failed) show without them.
 * The rows become one list in @paws/core/portfolio (records.ts), shared with P&L and the chat.
 * The only file here that touches native() or the store.
 */
import { isTauri } from "@tauri-apps/api/core";
import { createTauriPlatform } from "@paws/core/platform/tauri";
import { buildRecords, detailsKey, type IncomingRow, type TrackedRow, type TxDetails, type TxRecord } from "@paws/core/portfolio";
import { formatUnits } from "@paws/core/chain";
import { call, native, recordState, type BroadcastResult, type SendStatus } from "@/lib/backend";

export type { TxDetails, TxInitiator, TxRecord, TxStatus } from "@paws/core/portfolio";

/** The only chain PAWS runs on for now. */
export const SEPOLIA = "eip155:11155111";
const RECENT_PENDING_MS = 24 * 60 * 60 * 1000;

const storage = () => createTauriPlatform().storage;

/** Saves a transaction's details. Called after its hash is tracked and before it is broadcast. */
export const saveTxDetails = (chainId: string, hash: string, details: TxDetails) => storage().set(detailsKey(chainId, hash), details);

/** An account's transactions on a chain (sent + received), newest first. Empty in the browser preview. */
export async function listHistory(chainId: string, account: string): Promise<TxRecord[]> {
  if (!isTauri()) return [];
  const [rows, incoming] = await Promise.all([
    native<TrackedRow[]>("list_tracked_transactions", { chainId, accountAddress: account }),
    native<IncomingRow[]>("list_incoming_transfers", { chainId, accountAddress: account }).catch(() => [] as IncomingRow[]),
  ]);
  const records = await buildRecords(rows, incoming, (key) => storage().get<unknown>(key));
  return Promise.all(
    records.map(async (row) => (isUnverifiedAtomicSwap(row) ? (await refreshPendingRow(chainId, row)) ?? row : row)),
  );
}

export function isUnverifiedAtomicSwap(row: TxRecord): boolean {
  return Boolean(
    row.details?.atomicSwap &&
      !row.details.received &&
      row.receiptStatus !== 0 &&
      row.status !== "dropped" &&
      row.status !== "replaced",
  );
}

export function isRecentPending(row: TxRecord, cutoff = Date.now() - RECENT_PENDING_MS): boolean {
  return !row.details?.atomicSwap && (row.status === "pending" || row.status === "unknown") && row.receiptStatus === null && row.createdAt >= cutoff;
}

export async function refreshPendingRow(chainId: string, row: TxRecord): Promise<TxRecord | null> {
  if (isUnverifiedAtomicSwap(row)) {
    const status = await call<(Pick<BroadcastResult, "status" | "hash" | "blockNumber" | "blockHash"> & {
      tokenOut?: string;
      amountOutRaw?: string;
    }) | null>("swap.atomicStatus", { hash: row.txHash }).catch(() => null);
    if (status?.hash.toLowerCase() !== row.txHash.toLowerCase() || !status.blockNumber || !status.blockHash || !row.details) return null;
    let details = row.details;
    if (status.status === "success") {
      if ((status.tokenOut !== "ETH" && status.tokenOut !== "WETH") || !status.amountOutRaw || !/^[1-9]\d*$/.test(status.amountOutRaw)) {
        return null;
      }
      details = { ...row.details, received: { amount: formatUnits(BigInt(status.amountOutRaw), 18), token: status.tokenOut } };
      await saveTxDetails(chainId, row.txHash, details).catch(() => {});
    } else if (status.status !== "reverted") {
      return null;
    }
    if (row.receiptStatus === null || status.status === "reverted") {
      await recordState(chainId, status).catch(() => {});
      return {
        ...row,
        details,
        status: "included",
        blockNumber: status.blockNumber,
        blockHash: status.blockHash,
        receiptStatus: status.status === "success" ? 1 : 0,
      };
    }
    return details !== row.details ? { ...row, details } : null;
  }

  const s = await call<SendStatus>("send.status", { hash: row.txHash }).catch(() => null);
  if (!s) return null;
  if (s.outcome === "confirmed" || s.outcome === "included" || s.outcome === "reverted") {
    const updated: TxRecord = {
      ...row,
      status: s.outcome === "confirmed" ? "finalized" : "included",
      blockNumber: s.blockNumber,
      blockHash: s.blockHash,
      receiptStatus: s.outcome === "reverted" ? 0 : 1,
    };
    await recordState(chainId, {
      hash: row.txHash,
      status: s.outcome === "reverted" ? "reverted" : "success",
      blockNumber: s.blockNumber,
      blockHash: s.blockHash,
    }).catch(() => {});
    return updated;
  }
  if (s.outcome === "dropped" || s.outcome === "replaced") {
    await native("update_tracked_transaction", {
      chainId,
      txHash: row.txHash,
      status: s.outcome,
      blockNumber: null,
      blockHash: null,
      receiptStatus: null,
    }).catch(() => {});
    return { ...row, status: s.outcome };
  }
  return null;
}
