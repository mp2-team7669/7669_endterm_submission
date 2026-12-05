/**
 * Finds the ERC-20/ERC-721 Transfer events that involve the user's address.
 *
 * eth_getLogs is filtered by topic: topic0 = Transfer, topic1 = from, topic2 = to. One query finds
 * what the user SENT (topic1 = user), another what they RECEIVED (topic2 = user). Self-transfers
 * show up in both and are de-duplicated.
 *
 * RPCs limit how many blocks one eth_getLogs call may cover, so ranges are split into chunks. When
 * the RPC refuses, the chunk is halved and retried; after quiet chunks it grows again (adaptive).
 * Every returned log is validated against what we asked for (safety.ts) before it is used.
 *
 * backfill() scans OLD history for imported wallets, newest blocks first, saving progress after every
 * chunk so it can resume after the app closes.
 */
import { getTokenList, type ChainConfig } from "./config";
import { addressToTopic, fromQuantity, normalizeAddress, toQuantity, TRANSFER_TOPIC } from "./encoding";
import type { ChainCache } from "./cache";
import { isRangeTooLargeError, type RpcClient } from "./rpc";
import { classifyTransfer, validateLogs, type ClassifyContext, type LogFilter, type RawLog } from "./safety";
import type { PollCursor, TransferLog } from "./types";

/** Stream ids for chain/cache.ts. Bump the version suffix whenever the filter changes. */
export const STREAMS = {
  /** Live transfers in + out, advanced by the poller. */
  transfers: "erc20-transfers:v1",
  /** Old history scanned by backfill(); its cursor is the LOWEST block scanned so far. */
  backfill: "erc20-backfill:v1",
} as const;

/** Most transfers kept per stream in storage. TODO(storage-owner): rough cap until a real table exists. */
export const MAX_STORED_TRANSFERS = 2_000;

export interface LogDeps {
  rpc: RpcClient;
  chain: ChainConfig;
}

export interface TransferQueryOptions {
  direction?: "in" | "out" | "both";
  /** Only these token contracts (lowercase). Omit for all tokens. */
  tokenAddresses?: string[];
  /** First chunk size in blocks; defaults to the chain's logChunkSize. */
  chunkSize?: number;
  /** Saved contacts, used to flag look-alike (poisoning) addresses. */
  contacts?: string[];
}

/**
 * Runs eth_getLogs over [fromBlock, toBlock] in adaptive chunks for ONE direction and returns the
 * validated raw logs. Halves the chunk when the RPC says the range is too large; grows it back
 * (up to 8x the start size) after chunks with few results.
 */
export async function fetchLogsChunked(
  rpc: RpcClient,
  filter: LogFilter,
  startChunk: number,
): Promise<{ logs: RawLog[]; chunksUsed: number; rejected: number }> {
  const topics =
    filter.direction === "out" ? [TRANSFER_TOPIC, addressToTopic(filter.account)] : [TRANSFER_TOPIC, null, addressToTopic(filter.account)];
  const maxChunk = BigInt(startChunk * 8);
  let chunk = BigInt(Math.max(1, startChunk));
  let from = filter.fromBlock;
  const logs: RawLog[] = [];
  let chunksUsed = 0;
  let rejected = 0;

  while (from <= filter.toBlock) {
    const to = from + chunk - 1n > filter.toBlock ? filter.toBlock : from + chunk - 1n;
    try {
      const raw = await rpc.request<unknown>("eth_getLogs", [
        {
          fromBlock: toQuantity(from),
          toBlock: toQuantity(to),
          topics,
          ...(filter.tokenAddresses ? { address: filter.tokenAddresses } : {}),
        },
      ]);
      const checked = validateLogs(raw, { ...filter, fromBlock: from, toBlock: to });
      logs.push(...checked.valid);
      rejected += checked.rejected;
      chunksUsed++;
      if (checked.valid.length < 1_000 && chunk * 2n <= maxChunk) chunk *= 2n; // quiet range: try bigger
      from = to + 1n;
    } catch (e) {
      if (!isRangeTooLargeError(e) || chunk === 1n) throw e;
      chunk = chunk / 2n > 0n ? chunk / 2n : 1n; // too big: halve and retry the same start block
    }
  }
  return { logs, chunksUsed, rejected };
}

/** Builds the classify context (curated tokens count as "known"). */
function classifyContext(chain: ChainConfig, account: string, contacts?: string[]): ClassifyContext {
  return {
    chainId: chain.chainId,
    account,
    knownTokens: new Set(getTokenList(chain.chainId).map((t) => t.address)),
    contacts: contacts?.map((c) => c.toLowerCase()),
  };
}

/**
 * Returns the user's Transfer events in [fromBlock, toBlock], validated, classified and sorted
 * oldest first. Direction "both" (the default) runs the two queries and removes duplicates.
 */
export async function getTransferLogs(
  deps: LogDeps,
  account: string,
  fromBlock: bigint,
  toBlock: bigint,
  opts: TransferQueryOptions = {},
): Promise<{ transfers: TransferLog[]; chunksUsed: number; rejected: number }> {
  const acct = normalizeAddress(account);
  const directions: ("in" | "out")[] = opts.direction === "in" ? ["in"] : opts.direction === "out" ? ["out"] : ["out", "in"];
  const chunkSize = opts.chunkSize ?? deps.chain.logChunkSize;
  const ctx = classifyContext(deps.chain, acct, opts.contacts);
  const seen = new Map<string, TransferLog>();
  let chunksUsed = 0;
  let rejected = 0;

  for (const direction of directions) {
    const res = await fetchLogsChunked(
      deps.rpc,
      { account: acct, fromBlock, toBlock, direction, tokenAddresses: opts.tokenAddresses?.map((t) => t.toLowerCase()) },
      chunkSize,
    );
    chunksUsed += res.chunksUsed;
    rejected += res.rejected;
    for (const log of res.logs) {
      const t = classifyTransfer(log, ctx);
      seen.set(`${t.txHash}:${t.logIndex}`, t); // self-transfers appear in both queries
    }
  }
  const transfers = [...seen.values()].sort((a, b) =>
    a.blockNumber === b.blockNumber ? a.logIndex - b.logIndex : BigInt(a.blockNumber) < BigInt(b.blockNumber) ? -1 : 1,
  );
  return { transfers, chunksUsed, rejected };
}

/**
 * Public endpoint: the user's transfers between two blocks ("latest" allowed as the end).
 * Returns the transfers plus what range was actually scanned.
 */
export async function checkLogs(
  deps: LogDeps,
  account: string,
  startBlock: bigint,
  endBlock: bigint | "latest",
  opts: TransferQueryOptions = {},
): Promise<{ transfers: TransferLog[]; scannedFrom: string; scannedTo: string; chunksUsed: number; rejected: number }> {
  const end = endBlock === "latest" ? fromQuantity(await deps.rpc.request<string>("eth_blockNumber")) : endBlock;
  if (startBlock > end) throw new Error("startBlock is after endBlock.");
  const res = await getTransferLogs(deps, account, startBlock, end, opts);
  return { ...res, scannedFrom: startBlock.toString(), scannedTo: end.toString() };
}

/**
 * Scans old history for an imported wallet, NEWEST blocks first, down to `fromBlock`.
 * After each chunk it saves the transfers and the lowest block scanned (the backfill stream's
 * cursor) in one write, so it resumes where it stopped. Calls onProgress after every chunk.
 *
 * TODO(product): decide the default `fromBlock` (e.g. last ~30 days) and whether full history is
 * opt-in. Scanning from block 0 can take thousands of RPC calls on providers with small limits.
 */
export async function backfill(
  deps: LogDeps & { cache: ChainCache },
  account: string,
  opts: { fromBlock: bigint; toBlock: bigint; chunkSize?: number; onProgress?: (lowestScanned: bigint) => void },
): Promise<void> {
  const acct = normalizeAddress(account);
  const step = BigInt(opts.chunkSize ?? deps.chain.logChunkSize);
  const saved = await deps.cache.getStream<TransferLog>(deps.chain.chainId, acct, STREAMS.backfill);
  let top = saved.cursor ? BigInt(saved.cursor.blockNumber) - 1n : opts.toBlock; // resume below what's done
  let results = saved.results;

  while (top >= opts.fromBlock) {
    const bottom = top - step + 1n > opts.fromBlock ? top - step + 1n : opts.fromBlock;
    const { transfers } = await getTransferLogs(deps, acct, bottom, top);
    const header = await deps.rpc.request<{ hash?: string } | null>("eth_getBlockByNumber", [toQuantity(bottom), false]);
    if (!header?.hash) throw new Error(`RPC returned no header for block ${bottom}.`);
    const cursor: PollCursor = { blockNumber: bottom.toString(), blockHash: header.hash.toLowerCase() };
    results = [...transfers, ...results].slice(0, MAX_STORED_TRANSFERS); // TODO(storage-owner): rough cap
    await deps.cache.saveStream(deps.chain.chainId, acct, STREAMS.backfill, { cursor, results });
    opts.onProgress?.(bottom);
    if (bottom === 0n) break;
    top = bottom - 1n;
  }
}
