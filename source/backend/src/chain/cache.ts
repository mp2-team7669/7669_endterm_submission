/**
 * Local persistence for the reading pipeline: poller cursors and the results they produced,
 * balances, the tokens we track, and transactions we are watching.
 *
 * Everything goes through Platform.storage (a JSON key-value store inside the encrypted SQLCipher
 * database). That store only works while the user's storage profile is UNLOCKED: before unlock, every
 * call fails, which is why sync.ts checks isAvailable() first.
 *
 * Atomicity rule from frontend/src-tauri/schema/README.md ("save polling results and advance the
 * cursor in the same transaction"): each stream is ONE kv record { cursor, results }, written with
 * one set(), so results and cursor can never get out of step.
 *
 * TODO(storage-owner): ROUGH placeholder over kv. The database already has dedicated tables that
 * fit this data better:
 *   - tracked_transactions -> replace getTrackedTxs/saveTrackedTx (needs TS-callable access)
 *   - polling_progress     -> replace the cursor part of getStream/saveStream (must still be saved
 *                             atomically together with the results)
 *   - balances, transfers and tracked tokens have no table yet; they stay in kv until one exists.
 * Also missing: a size cap/pruning policy for stored transfers, balance snapshots per block for
 * reorg rollback, and protection against two writers doing read-modify-write at the same time.
 * Keep the ChainCache interface stable so chain/ code doesn't change when the backend does.
 */
import type { Platform } from "../platform/types";
import type { PollCursor, TrackedTx } from "./types";

/** A token balance as stored (amounts as decimal strings). */
export interface StoredBalance {
  token: string; // token address, or "ETH"
  symbol: string;
  decimals: number;
  rawAmount: string;
  blockNumber: string;
  irregular: boolean;
}

/** A token we watch for this account (from the curated list or discovered in Transfer logs). */
export interface TrackedToken {
  address: string;
  symbol: string; // already sanitized
  name: string; // already sanitized
  decimals: number;
  /** Name/symbol looked like spam or an injection attempt: hide by default in the UI. */
  suspicious: boolean;
  /** Balance didn't match its Transfer logs at least once: re-verify it every block. */
  irregular: boolean;
}

/** One polling stream: where it got to, plus what it found (saved together in one write). */
export interface StreamRecord<T> {
  cursor: PollCursor | null;
  results: T[];
}

export interface ChainCache {
  /** False while the storage profile is locked (or storage is otherwise unusable). */
  isAvailable(): Promise<boolean>;
  getStream<T>(chainId: string, account: string, streamId: string): Promise<StreamRecord<T>>;
  /** Saves results and cursor in ONE write. */
  saveStream<T>(chainId: string, account: string, streamId: string, record: StreamRecord<T>): Promise<void>;
  getBalances(chainId: string, account: string): Promise<Record<string, StoredBalance>>;
  saveBalances(chainId: string, account: string, balances: Record<string, StoredBalance>): Promise<void>;
  getTrackedTokens(chainId: string, account: string): Promise<Record<string, TrackedToken>>;
  saveTrackedTokens(chainId: string, account: string, tokens: Record<string, TrackedToken>): Promise<void>;
  getTrackedTxs(chainId: string, account: string): Promise<TrackedTx[]>;
  /** Inserts or replaces one tracked transaction (matched by txHash). */
  saveTrackedTx(tx: TrackedTx): Promise<void>;
}

/** Builds the kv key for one piece of data; accounts are lowercased so keys are stable. */
function key(chainId: string, account: string, kind: string): string {
  return `chain:${chainId}:${account.toLowerCase()}:${kind}`;
}

/** Creates the kv-backed cache. TODO(storage-owner): rough version, see the file header. */
export function createChainCache(storage: Platform["storage"]): ChainCache {
  return {
    async isAvailable() {
      try {
        await storage.get("chain:probe");
        return true;
      } catch {
        return false; // locked profile: storage_get fails until unlock
      }
    },
    async getStream<T>(chainId: string, account: string, streamId: string) {
      return (await storage.get<StreamRecord<T>>(key(chainId, account, `stream:${streamId}`))) ?? { cursor: null, results: [] };
    },
    async saveStream<T>(chainId: string, account: string, streamId: string, record: StreamRecord<T>) {
      await storage.set(key(chainId, account, `stream:${streamId}`), record);
    },
    async getBalances(chainId, account) {
      return (await storage.get<Record<string, StoredBalance>>(key(chainId, account, "balances"))) ?? {};
    },
    async saveBalances(chainId, account, balances) {
      await storage.set(key(chainId, account, "balances"), balances);
    },
    async getTrackedTokens(chainId, account) {
      return (await storage.get<Record<string, TrackedToken>>(key(chainId, account, "tokens"))) ?? {};
    },
    async saveTrackedTokens(chainId, account, tokens) {
      await storage.set(key(chainId, account, "tokens"), tokens);
    },
    async getTrackedTxs(chainId, account) {
      return (await storage.get<TrackedTx[]>(key(chainId, account, "txs"))) ?? [];
    },
    async saveTrackedTx(tx) {
      // TODO(storage-owner): read-modify-write; two writers at once can lose an update.
      const k = key(tx.chainId, tx.from, "txs");
      const all = (await storage.get<TrackedTx[]>(k)) ?? [];
      const i = all.findIndex((t) => t.txHash.toLowerCase() === tx.txHash.toLowerCase());
      if (i >= 0) all[i] = tx;
      else all.push(tx);
      await storage.set(k, all);
    },
  };
}
