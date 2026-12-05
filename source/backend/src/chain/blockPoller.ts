/**
 * The single block poller for the whole app.
 *
 * Every few seconds it asks the node for the latest block number (one cheap call). Balances, logs
 * and transaction states can only change when a new block arrives (~12 s on Ethereum), so the heavy
 * work runs only then: the poller hands the new block range to its listeners (sync.ts wires logs,
 * balances and receipts to it) and advances its cursor only if every listener succeeded. A failure
 * means the same range is retried on the next tick, so nothing is skipped.
 *
 * Also:
 *  - speed modes: "fast" while a transaction is pending, "normal", "background" when minimized
 *  - catch-up: after the app was closed or asleep, missed blocks are processed in bounded steps
 *  - reorgs: before moving on, it re-reads the hash of the block the cursor points at; if the chain
 *    replaced that block, it rewinds the cursor by `reorgDepth` blocks and tells listeners
 *
 * TODO(rpc-owner): when the RPC client supports WebSockets, subscribe to eth_subscribe("newHeads")
 * and keep this polling loop only as the fallback.
 * TODO(frontend): call setMode("background") when the window is hidden/minimized and back to
 * "normal" when it's visible. The webview may throttle timers in the background anyway.
 */
import { logger } from "../utils/logger";
import { fromQuantity, toQuantity } from "./encoding";
import type { RpcClient } from "./rpc";
import type { PollCursor } from "./types";

export type PollerMode = "fast" | "normal" | "background";

/** A run of new blocks, inclusive. toHash becomes the new cursor's hash. */
export interface BlockRange {
  from: bigint;
  to: bigint;
  toHash: string;
}

export interface PollerOptions {
  /** Milliseconds between checks per mode. */
  intervals?: Partial<Record<PollerMode, number>>;
  /** Most blocks handed to listeners in one step while catching up. */
  maxBlocksPerStep?: number;
  /** How far back to rewind when a reorg is detected. */
  reorgDepth?: number;
  /** Resume after this saved cursor. Null/undefined = start from the current head. */
  startAfter?: PollCursor | null;
}

export interface BlockPoller {
  start(): void;
  stop(): void;
  setMode(mode: PollerMode): void;
  /** Registers a listener for new block ranges. Returns an unsubscribe function. */
  onNewBlocks(listener: (range: BlockRange) => Promise<void>): () => void;
  /** Registers a listener told the first block that must be re-processed after a reorg. */
  onReorg(listener: (fromBlock: bigint) => Promise<void>): () => void;
  /** Where the poller currently is (null before the first successful tick). */
  getCursor(): PollCursor | null;
}

// TODO(tuning): rough defaults, adjust after testing against the real RPC limits.
const DEFAULT_INTERVALS: Record<PollerMode, number> = { fast: 2_000, normal: 4_000, background: 30_000 };
const DEFAULT_MAX_BLOCKS_PER_STEP = 500;
const DEFAULT_REORG_DEPTH = 12;

/** Fetches a block header's number and hash (no transactions). */
async function getBlockHeader(rpc: RpcClient, block: bigint | "latest"): Promise<{ number: bigint; hash: string }> {
  const tag = block === "latest" ? "latest" : toQuantity(block);
  const b = await rpc.request<{ number?: string; hash?: string } | null>("eth_getBlockByNumber", [tag, false]);
  if (!b?.number || !b.hash || !/^0x[0-9a-fA-F]{64}$/.test(b.hash)) throw new Error(`RPC returned no header for block ${tag}.`);
  return { number: fromQuantity(b.number), hash: b.hash.toLowerCase() };
}

/** Creates a poller. Nothing happens until start() is called. */
export function createBlockPoller(rpc: RpcClient, opts: PollerOptions = {}): BlockPoller {
  const intervals = { ...DEFAULT_INTERVALS, ...opts.intervals };
  const maxStep = BigInt(opts.maxBlocksPerStep ?? DEFAULT_MAX_BLOCKS_PER_STEP);
  const reorgDepth = BigInt(opts.reorgDepth ?? DEFAULT_REORG_DEPTH);
  const blockListeners = new Set<(r: BlockRange) => Promise<void>>();
  const reorgListeners = new Set<(fromBlock: bigint) => Promise<void>>();

  let cursor: { number: bigint; hash: string } | null = opts.startAfter
    ? { number: BigInt(opts.startAfter.blockNumber), hash: opts.startAfter.blockHash.toLowerCase() }
    : null;
  let mode: PollerMode = "normal";
  let running = false;
  let ticking = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  /** Schedules the next tick (immediately when still catching up). */
  function schedule(delayMs: number) {
    if (!running) return;
    clearTimeout(timer);
    timer = setTimeout(() => void tick(), delayMs);
  }

  /** Runs every listener of a set in order; any failure rejects (so the cursor won't advance). */
  async function runAll<A>(listeners: Set<(a: A) => Promise<void>>, arg: A) {
    for (const l of listeners) await l(arg);
  }

  /** One poll: reorg check, then hand the next range of new blocks to the listeners. */
  async function tick() {
    if (ticking || !running) return;
    ticking = true;
    let behind = false;
    try {
      const latest = fromQuantity(await rpc.request<string>("eth_blockNumber"));

      if (!cursor) {
        // First run with no saved cursor: start from the current head; nothing to process yet.
        cursor = await getBlockHeader(rpc, latest);
        return;
      }

      // Reorg check: is the block we stopped at still part of the chain?
      const current = await getBlockHeader(rpc, cursor.number);
      if (current.hash !== cursor.hash) {
        const rewindTo = cursor.number > reorgDepth ? cursor.number - reorgDepth : 0n;
        logger.warn(`Reorg detected at block ${cursor.number}; re-processing from ${rewindTo + 1n}.`);
        await runAll(reorgListeners, rewindTo + 1n);
        cursor = await getBlockHeader(rpc, rewindTo);
        behind = true;
        return;
      }

      if (latest <= cursor.number) return; // no new block yet

      const to = latest - cursor.number > maxStep ? cursor.number + maxStep : latest;
      const toHeader = await getBlockHeader(rpc, to);
      await runAll(blockListeners, { from: cursor.number + 1n, to, toHash: toHeader.hash });
      cursor = { number: to, hash: toHeader.hash };
      behind = to < latest;
    } catch (e) {
      logger.warn(`Block poll failed; will retry: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      ticking = false;
      schedule(behind ? 0 : intervals[mode]);
    }
  }

  return {
    start() {
      if (running) return;
      running = true;
      schedule(0);
    },
    stop() {
      running = false;
      clearTimeout(timer);
    },
    setMode(next) {
      if (next === mode) return;
      mode = next;
      if (running && !ticking) schedule(intervals[mode]);
    },
    onNewBlocks(listener) {
      blockListeners.add(listener);
      return () => blockListeners.delete(listener);
    },
    onReorg(listener) {
      reorgListeners.add(listener);
      return () => reorgListeners.delete(listener);
    },
    getCursor() {
      return cursor ? { blockNumber: cursor.number.toString(), blockHash: cursor.hash } : null;
    },
  };
}
