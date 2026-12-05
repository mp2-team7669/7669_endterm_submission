// @pipeline pnl
/**
 * An account's transaction history as one list (moved from frontend features/history/api.ts, so the
 * history screen, the P&L screens and the chat build it the same way). Pure: the caller reads the rows.
 *
 *   - tracked_transactions (Rust list_tracked_transactions): hash, nonce, status, block, times. Saved
 *     before every broadcast by the app's Send / Swap and by the scheduler.
 *   - the details that table doesn't hold (amount, token, recipient, who started it), saved by the UI
 *     under one key-value entry per transaction (`detailsKey`). Rows without one show without them.
 *   - incoming_transfers (Rust list_incoming_transfers): received payments.
 */

/** `tracked_transactions.status` (src-tauri/schema/001_local_storage.sql). */
export type TxStatus = "unknown" | "pending" | "included" | "finalized" | "dropped" | "replaced";

/** Who started it, for the history tabs (By you / By Mittens / Scheduled), or received externally. */
export type TxInitiator = "you" | "mittens" | "scheduled" | "received";

/** What is shown about a transaction beyond the tracked row. Amounts are exact decimal strings. */
export interface TxDetails {
  kind: "send" | "swap" | "approve" | "receive";
  amount: string;
  token: string;
  /** Send: the receiver. Swap: your own account (the output comes back to you). Approve: the spender. Receive: the sender. */
  recipient: string;
  initiator: TxInitiator;
  /** Atomic swaps need separate delivery evidence before the output appears in history. */
  atomicSwap?: true;
  /** Swap only: legacy quote or verified atomic output. */
  received?: { amount: string; token: string };
}

/** One row: a tracked or received transaction, plus its details if they were saved. */
export interface TxRecord {
  chainId: string;
  txHash: string;
  accountAddress: string;
  nonce: string;
  status: TxStatus;
  blockNumber: string | null;
  blockHash: string | null;
  /** 1 = succeeded, 0 = reverted (failed); null until included. */
  receiptStatus: 0 | 1 | null;
  createdAt: number;
  updatedAt: number;
  details: TxDetails | null;
}

/** A tracked_transactions row as Rust returns it. */
export interface TrackedRow {
  chainId: string;
  txHash: string;
  accountAddress: string;
  nonce: string;
  status: string;
  blockNumber?: string | null;
  blockHash?: string | null;
  receiptStatus?: number | null;
  createdAt: number | null;
  updatedAt: number | null;
}

/** An incoming_transfers row as Rust returns it (reorged rows are already left out). */
export interface IncomingRow {
  chainId: string;
  txHash: string;
  recipient: string;
  sender: string;
  displayAmount: string;
  displayAsset: string;
  blockNumber: string;
  blockHash: string;
  status: string;
  createdAt: number | null;
  updatedAt: number | null;
}

/** The key-value entry holding one transaction's details. */
export const detailsKey = (chainId: string, hash: string) => `history.tx:${chainId}:${hash.toLowerCase()}`;

const isText = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const isKind = (v: unknown): v is TxDetails["kind"] => v === "send" || v === "swap" || v === "approve" || v === "receive";
const isInitiator = (v: unknown): v is TxInitiator => v === "you" || v === "mittens" || v === "scheduled" || v === "received";
const field = (v: unknown, key: string): unknown => (typeof v === "object" && v !== null ? Reflect.get(v, key) : undefined);
const STATUSES: readonly string[] = ["unknown", "pending", "included", "finalized", "dropped", "replaced"];

/** Stored JSON is checked before it is used: anything malformed counts as "no details". */
export function asDetails(v: unknown): TxDetails | null {
  const [kind, amount, token, recipient, initiator] = ["kind", "amount", "token", "recipient", "initiator"].map((k) => field(v, k));
  if (!isKind(kind) || !isText(amount) || !isText(token) || !isText(recipient) || !isInitiator(initiator)) return null;
  const r = field(v, "received");
  const [rAmount, rToken] = [field(r, "amount"), field(r, "token")];
  return { kind, amount, token, recipient, initiator, ...(kind === "swap" && field(v, "atomicSwap") === true ? { atomicSwap: true } : {}), ...(isText(rAmount) && isText(rToken) ? { received: { amount: rAmount, token: rToken } } : {}) };
}

/** Sent and received transactions as one list, newest first. `details` reads a saved entry (null if none or failed). */
export async function buildRecords(tracked: readonly TrackedRow[], incoming: readonly IncomingRow[], details: (key: string) => Promise<unknown>): Promise<TxRecord[]> {
  const sent = await Promise.all(
    tracked.map(async (r): Promise<TxRecord> => ({
      chainId: r.chainId,
      txHash: r.txHash,
      accountAddress: r.accountAddress,
      nonce: r.nonce,
      status: (STATUSES.includes(r.status) ? r.status : "unknown") as TxStatus,
      blockNumber: r.blockNumber ?? null,
      blockHash: r.blockHash ?? null,
      receiptStatus: r.receiptStatus === 0 || r.receiptStatus === 1 ? r.receiptStatus : null,
      createdAt: r.createdAt ?? 0,
      updatedAt: r.updatedAt ?? 0,
      details: asDetails(await details(detailsKey(r.chainId, r.txHash)).catch(() => null)),
    })),
  );
  const received = incoming.map((r): TxRecord => ({
    chainId: r.chainId,
    txHash: r.txHash,
    accountAddress: r.recipient,
    nonce: "0",
    status: r.status === "confirmed" ? "finalized" : "included",
    blockNumber: r.blockNumber,
    blockHash: r.blockHash,
    receiptStatus: 1,
    createdAt: r.createdAt ?? 0,
    updatedAt: r.updatedAt ?? 0,
    details: { kind: "receive", amount: r.displayAmount, token: r.displayAsset, recipient: r.sender, initiator: "received" },
  }));
  return [...sent, ...received].sort((a, b) => b.createdAt - a.createdAt);
}
