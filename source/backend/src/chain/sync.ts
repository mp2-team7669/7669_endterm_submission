/**
 * Wires the reading pipeline together for one account on one chain:
 *
 *   storage unlocked? ──► resolve address ──► first load: reconcileAll() (instant balances)
 *        │
 *        ▼
 *   blockPoller ── new blocks ──► getTransferLogs() ──► save results + cursor (one write)
 *                                   ├─► balanceUpdate()       ──► "balancesUpdated"
 *                                   ├─► checkAllPending()     ──► "txStatusChanged"
 *                                   └─► every N blocks: reconcileAll()
 *               ── reorg ──────────► drop stored transfers from that block, rewind, reconcile
 *
 * The UI listens with on(event, cb) and never polls itself.
 * Must start only AFTER the user unlocks their storage profile: saved data lives in the encrypted
 * database. If storage becomes locked while running, sync stops and emits "locked"; start it again
 * after the next unlock and it catches up from its saved cursor (no data is lost, only delayed).
 */
import type { Platform } from "../platform/types";
import { logger } from "../utils/logger";
import { resolveAddress } from "./account";
import { balanceUpdate, reconcileAll } from "./balances";
import { createBlockPoller, type BlockPoller, type PollerMode } from "./blockPoller";
import type { ChainCache } from "./cache";
import type { ChainConfig } from "./config";
import { fromQuantity, toQuantity } from "./encoding";
import { getTransferLogs, MAX_STORED_TRANSFERS, STREAMS } from "./logs";
import { checkAllPending, isFinal } from "./receipts";
import type { RpcClient } from "./rpc";
import type { BalanceResult, PollCursor, TransferLog, TxStatus } from "./types";

export interface SyncDeps {
  rpc: RpcClient;
  chain: ChainConfig;
  cache: ChainCache;
  platform: Pick<Platform, "wallet">;
}

export interface SyncEvents {
  balancesUpdated: BalanceResult[];
  transfersFound: TransferLog[];
  txStatusChanged: TxStatus[];
  /** Storage got locked: sync stopped. Restart after unlock. */
  locked: undefined;
  error: Error;
}

export interface ChainSync {
  readonly account: string;
  stop(): void;
  /** Window hidden/minimized -> true (slower polling); visible -> false. */
  setBackground(background: boolean): void;
  on<K extends keyof SyncEvents>(event: K, listener: (payload: SyncEvents[K]) => void): () => void;
}

/** Re-read every tracked token every this many blocks. TODO(tuning): rough value (~5 min). */
const RECONCILE_EVERY_BLOCKS = 25n;

/** Minimal typed event emitter (listener errors are logged, never thrown into the pipeline). */
function createEmitter() {
  const listeners = new Map<keyof SyncEvents, Set<(p: never) => void>>();
  return {
    on<K extends keyof SyncEvents>(event: K, l: (p: SyncEvents[K]) => void) {
      const set = listeners.get(event) ?? new Set();
      set.add(l as (p: never) => void);
      listeners.set(event, set);
      return () => void set.delete(l as (p: never) => void);
    },
    emit<K extends keyof SyncEvents>(event: K, payload: SyncEvents[K]) {
      for (const l of listeners.get(event) ?? []) {
        try {
          (l as (p: SyncEvents[K]) => void)(payload);
        } catch (e) {
          logger.warn(`chain sync listener for '${event}' failed: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    },
  };
}

/** Header (number + hash) of a block, for cursors. */
async function headerAt(rpc: RpcClient, block: bigint | "latest"): Promise<PollCursor> {
  const tag = block === "latest" ? "latest" : toQuantity(block);
  const b = await rpc.request<{ number?: string; hash?: string } | null>("eth_getBlockByNumber", [tag, false]);
  if (!b?.number || !b.hash) throw new Error(`RPC returned no header for block ${tag}.`);
  return { blockNumber: fromQuantity(b.number).toString(), blockHash: b.hash.toLowerCase() };
}

/**
 * Starts syncing one account (address or wallet name/id). Throws if storage is locked.
 * Returns a handle to listen to events and stop it.
 */
export async function startChainSync(deps: SyncDeps, walletOrAddress: string): Promise<ChainSync> {
  if (!(await deps.cache.isAvailable())) throw new Error("Storage is locked: unlock your profile before syncing.");
  const { chain, cache, rpc } = deps;
  const account = await resolveAddress(deps.platform, walletOrAddress, chain.chainId);
  const events = createEmitter();

  // First run for this account: instant balances from the curated list, then start at the head.
  let stream = await cache.getStream<TransferLog>(chain.chainId, account, STREAMS.transfers);
  if (!stream.cursor) {
    const head = await headerAt(rpc, "latest");
    const { changed } = await reconcileAll(deps, account, BigInt(head.blockNumber));
    stream = { cursor: head, results: [] };
    await cache.saveStream(chain.chainId, account, STREAMS.transfers, stream);
    if (changed.length) events.emit("balancesUpdated", changed);
  }

  const poller: BlockPoller = createBlockPoller(rpc, { startAfter: stream.cursor });
  let background = false;

  /** Fast polling while a tx is open, else normal/background. */
  async function updateMode() {
    const open = (await cache.getTrackedTxs(chain.chainId, account)).some((t) => !isFinal(t.state));
    const mode: PollerMode = open ? "fast" : background ? "background" : "normal";
    poller.setMode(mode);
  }

  /** Stops everything if storage is locked; returns true when it did. */
  async function stopIfLocked(): Promise<boolean> {
    if (await cache.isAvailable()) return false;
    poller.stop();
    events.emit("locked", undefined);
    return true;
  }

  poller.onNewBlocks(async (range) => {
    try {
      // 1. Logs, then save results and cursor together (one write = atomic)
      const { transfers } = await getTransferLogs(deps, account, range.from, range.to);
      const saved = await cache.getStream<TransferLog>(chain.chainId, account, STREAMS.transfers);
      const results = [...saved.results, ...transfers].slice(-MAX_STORED_TRANSFERS); // TODO(storage-owner): rough cap
      await cache.saveStream(chain.chainId, account, STREAMS.transfers, {
        cursor: { blockNumber: range.to.toString(), blockHash: range.toHash },
        results,
      });
      if (transfers.length) events.emit("transfersFound", transfers);

      // 2. Balances (verified with balanceOf at range.to), with a periodic full re-check
      const { changed } = await balanceUpdate(deps, account, range, transfers);
      const full = range.to % RECONCILE_EVERY_BLOCKS === 0n ? (await reconcileAll(deps, account, range.to)).changed : [];
      if (changed.length || full.length) events.emit("balancesUpdated", [...changed, ...full]);

      // 3. Transaction statuses
      const statuses = await checkAllPending(deps, account, range.to);
      if (statuses.length) events.emit("txStatusChanged", statuses);
      await updateMode();
    } catch (e) {
      if (await stopIfLocked()) return;
      events.emit("error", e instanceof Error ? e : new Error(String(e)));
      throw e; // poller keeps its cursor and retries this range
    }
  });

  poller.onReorg(async (fromBlock) => {
    // Drop stored transfers from the replaced blocks; balances are fixed by reconcileAll.
    // TODO(storage-owner): keep balance snapshots per block so this can roll back exactly.
    const saved = await cache.getStream<TransferLog>(chain.chainId, account, STREAMS.transfers);
    const kept = saved.results.filter((t) => BigInt(t.blockNumber) < fromBlock);
    const cursor = await headerAt(rpc, fromBlock - 1n);
    await cache.saveStream(chain.chainId, account, STREAMS.transfers, { cursor, results: kept });
    const { changed } = await reconcileAll(deps, account, BigInt(cursor.blockNumber));
    if (changed.length) events.emit("balancesUpdated", changed);
  });

  await updateMode();
  poller.start();

  return {
    account,
    stop: () => poller.stop(),
    setBackground(b) {
      background = b;
      void updateMode().catch(() => undefined);
    },
    on: events.on,
  };
}
