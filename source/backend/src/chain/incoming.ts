/**
 * Incoming-payment scan for the native scheduler (`internal.chain.scan`). Read-only.
 *
 * Rust keeps the cursors and the results (frontend/src-tauri/src/notifications/monitor.rs); this
 * file only reads the chain for one bounded batch and reports what it found:
 *
 *   1. the RPC must be on the expected chain (eth_chainId)
 *   2. unconfirmed transfers Rust asks about: is their block still canonical, and deep enough?
 *   3. accounts without a cursor start at the current block (no history scan)
 *   4. a saved cursor whose block hash changed = reorganization: rewind that account
 *      `reorgDepth` blocks and scan nothing else this time
 *   5. otherwise scan [lowest cursor + 1, +maxBlocks] (capped at the head). When every account's proven
 *      balance, nonce and code are unchanged across the batch, no ETH came in and the full blocks are
 *      not downloaded (provenAccount; ~25 kB instead of ~2.4 MB a batch). Otherwise:
 *        native ETH: every transaction whose recipient is a monitored account, value > 0, and a
 *        successful receipt (eth_getBlockByNumber with full transactions)
 *        ERC-20: the existing getTransferLogs (eth_getLogs, validated and classified by safety.ts);
 *        transfers flagged as spam (zero value, address poisoning, suspicious metadata) are dropped
 *      blocks must chain together (parentHash) and logs must come from the scanned blocks, or the
 *      batch fails (reorganization during the scan) and Rust retries it.
 *
 * Unknown tokens: their contract name/symbol is never trusted; they are shown as a shortened
 * address with the raw integer amount. ETH moved by contract code (internal transactions) is not
 * visible here: that would need transaction tracing.
 */
import { formatUnits, getAddress, type Address, type Hex } from "viem";
import { findKnownToken, type ChainConfig } from "./config";
import { mergeFollowed } from "./followed";
import { fromQuantity, toQuantity } from "./encoding";
import { assertRpcChain } from "./endpoint";
import { getTransferLogs } from "./logs";
import { isRangeTooLargeError, type RpcClient } from "./rpc";

export interface Checkpoint {
  address: string;
  number: string;
  hash: string;
}

export interface ScanAccount {
  address: Address;
  cursor: { number: bigint; hash: Hex } | null;
}

export interface FollowedTokenInput {
  address: Address;
  symbol?: string;
  decimals?: number;
}

export interface ScanRequest {
  accounts: ScanAccount[];
  maxBlocks: number;
  /** Wider batch cap used only when provenAccount confirms zero ETH activity across the range. */
  quietMaxBlocks?: number;
  reorgDepth: number;
  verify: { number: bigint; hash: Hex }[];
  /** Tokens explicitly followed by the user (merged on top of curated defaults minus removedTokens). */
  addedTokens?: FollowedTokenInput[];
  /** Curated default token addresses the user muted/removed. */
  removedTokens?: Address[];
  /** Saved contact addresses (public hex only) for look-alike poisoning filtering. */
  contacts?: Address[];
}

export interface IncomingTransferOut {
  txHash: string;
  /** -1 for native ETH. */
  logIndex: number;
  recipient: string;
  sender: string;
  /** "ETH" or the token contract (lowercase). */
  asset: string;
  rawAmount: string;
  displayAmount: string;
  displayAsset: string;
  blockNumber: string;
  blockHash: string;
  /** True for native ETH and followed tokens; false for unlisted ERC-20 tokens (never notified). */
  followed: boolean;
}

export interface ScanResult {
  head: string;
  confirmations: number;
  verified: { number: string; hash: string; canonical: boolean; confirmed: boolean }[];
  initialized: Checkpoint[];
  rewinds: Checkpoint[];
  range: { from: string; to: string } | null;
  cursors: Checkpoint[];
  transfers: IncomingTransferOut[];
}

export class ReorgDuringScanError extends Error {
  constructor() {
    super("The chain changed while scanning (reorganization); the batch will be retried.");
    this.name = "ReorgDuringScanError";
  }
}

/** Transfer flags that mark spam: never notified. */
const SPAM_FLAGS = new Set(["zero_value", "possible_poisoning", "suspicious_metadata"]);
/** EVM system address emitted by some smart wallets / L2s for synthetic native-ETH Transfer logs. */
const SYSTEM_ADDRESS = "0xfffffffffffffffffffffffffffffffffffffffe";
const MAX_UNLISTED_PER_TX = 3;
const MAX_UNLISTED_PER_BATCH = 10;

type Header = { hash?: string; parentHash?: string; number?: string } | null;
type FullBlock = { hash?: string; parentHash?: string; transactions?: { hash?: string; from?: string; to?: string | null; value?: string }[] } | null;

const lower = (s: string) => s.toLowerCase();
const shortAddr = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const cleanSymbol = (s: string | undefined): string | undefined => {
  if (!s) return undefined;
  const cleaned = s.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, "").trim().slice(0, 16);
  return cleaned.length > 0 ? cleaned : undefined;
};

async function inBatches<T, R>(items: T[], size: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += size) out.push(...(await Promise.all(items.slice(i, i + size).map(fn))));
  return out;
}

/** An account's state at a block, proven (balance, nonce, whether it has code), or null if it can't be. */
export type ProvenAccount = (account: Address, block: bigint) => Promise<{ balance: bigint; nonce: bigint; hasCode: boolean } | null>;

/**
 * `forAccount` gives the client for lookups that reveal one monitored account (its receipts and its
 * token logs): the bridge keys each to that account's Tor circuit, so one scan never links two accounts.
 * Whole-block reads reveal no account and use `rpc`. `provenAccount` (optional) lets a quiet batch skip
 * the full blocks; without it every batch downloads them.
 */
export async function scanIncoming(
  rpc: RpcClient,
  chain: ChainConfig,
  req: ScanRequest,
  forAccount: (account: string) => RpcClient = () => rpc,
  provenAccount?: ProvenAccount,
): Promise<ScanResult> {
  if (!Number.isInteger(req.maxBlocks) || req.maxBlocks < 1 || req.maxBlocks > 100) throw new Error("maxBlocks must be 1-100.");
  if (!Number.isInteger(req.reorgDepth) || req.reorgDepth < 1 || req.reorgDepth > 128) throw new Error("reorgDepth must be 1-128.");
  await assertRpcChain(rpc, chain);
  const head = fromQuantity(await rpc.request<string>("eth_blockNumber"));
  const headers = new Map<bigint, Header>();
  const header = async (n: bigint): Promise<{ hash: string; parentHash: string }> => {
    if (!headers.has(n)) headers.set(n, await rpc.request<Header>("eth_getBlockByNumber", [toQuantity(n), false]));
    const h = headers.get(n);
    if (!h?.hash || !h.parentHash) throw new Error(`The RPC returned no block ${n}.`);
    return { hash: lower(h.hash), parentHash: lower(h.parentHash) };
  };
  const result: ScanResult = {
    head: head.toString(),
    confirmations: chain.confirmations,
    verified: [],
    initialized: [],
    rewinds: [],
    range: null,
    cursors: [],
    transfers: [],
  };

  // 2. Recorded but unconfirmed transfers: still canonical? deep enough?
  for (const v of req.verify) {
    if (v.number > head) continue;
    const canonical = (await header(v.number)).hash === lower(v.hash);
    result.verified.push({ number: v.number.toString(), hash: lower(v.hash), canonical, confirmed: canonical && head - v.number + 1n >= BigInt(chain.confirmations) });
  }

  // 3. New accounts start at the current block.
  for (const a of req.accounts.filter((x) => !x.cursor)) {
    result.initialized.push({ address: lower(a.address), number: head.toString(), hash: (await header(head)).hash });
  }

  // 4. Reorganized cursors: rewind and stop here.
  const scanning = req.accounts.filter((x): x is ScanAccount & { cursor: { number: bigint; hash: Hex } } => !!x.cursor);
  for (const a of scanning) {
    if (a.cursor.number > head || (await header(a.cursor.number)).hash !== lower(a.cursor.hash)) {
      const target = a.cursor.number > BigInt(req.reorgDepth) ? a.cursor.number - BigInt(req.reorgDepth) : 0n;
      const safe = target > head ? head : target;
      result.rewinds.push({ address: lower(a.address), number: safe.toString(), hash: (await header(safe)).hash });
    }
  }
  if (result.rewinds.length || !scanning.length) return result;

  // 5. One bounded batch (wider when catching up quietly without downloading full blocks).
  const lowest = scanning.reduce((m, a) => (a.cursor.number < m ? a.cursor.number : m), scanning[0]!.cursor.number);
  const from = lowest + 1n;
  if (from > head) return result;
  const smallTo = from + BigInt(req.maxBlocks) - 1n > head ? head : from + BigInt(req.maxBlocks) - 1n;
  const wideLimit = req.quietMaxBlocks && req.quietMaxBlocks > req.maxBlocks ? BigInt(req.quietMaxBlocks) : BigInt(req.maxBlocks);
  const wideTo = from + wideLimit - 1n > head ? head : from + wideLimit - 1n;

  // 5a. A quiet batch: incoming ETH always raises a plain account's balance, and only the account's own
  //     transactions (its nonce) lower it. Unchanged balance and nonce, no code (a delegated account's
  //     balance can move without its nonce), all proven: nothing came in, so no full blocks.
  const isQuiet = async (end: bigint): Promise<boolean> =>
    provenAccount !== undefined &&
    (await Promise.all(
      scanning.map(async (a) => {
        if (a.cursor.number >= end) return true;
        const start = a.cursor.number > from - 1n ? a.cursor.number : from - 1n;
        const [x, y] = await Promise.all([provenAccount(a.address, start), provenAccount(a.address, end)]);
        return !!x && !!y && !x.hasCode && !y.hasCode && x.balance === y.balance && x.nonce === y.nonce;
      }),
    )).every(Boolean);

  let quiet = wideTo > smallTo ? await isQuiet(wideTo) : false;
  const to = quiet ? wideTo : smallTo;
  if (!quiet) quiet = await isQuiet(to);
  result.range = { from: from.toString(), to: to.toString() };

  const numbers: bigint[] = [];
  for (let n = from; n <= to; n++) numbers.push(n);
  const hashes = new Map<bigint, string>();
  const blocks: FullBlock[] = quiet ? [] : await inBatches(numbers, 10, (n) => rpc.request<FullBlock>("eth_getBlockByNumber", [toQuantity(n), true]));
  if (quiet) {
    hashes.set(to, (await header(to)).hash);
  } else {
    let parent = (await header(from - 1n)).hash; // verified above through the lowest cursor
    blocks.forEach((b, i) => {
      if (!b?.hash || !b.parentHash || lower(b.parentHash) !== parent) throw new ReorgDuringScanError();
      parent = lower(b.hash);
      hashes.set(numbers[i]!, parent);
    });
  }

  const cursorOf = new Map(scanning.map((a) => [lower(a.address), a.cursor.number]));
  const monitored = new Set(cursorOf.keys());

  // Native ETH: recipient match, value > 0, successful receipt.
  for (const [i, b] of blocks.entries()) {
    const number = numbers[i]!;
    for (const tx of b!.transactions ?? []) {
      const recipient = tx.to ? lower(tx.to) : "";
      if (!monitored.has(recipient) || number <= (cursorOf.get(recipient) ?? head)) continue;
      const value = tx.value ? fromQuantity(tx.value) : 0n;
      if (value <= 0n || !tx.hash || !tx.from || lower(tx.from) === recipient) continue;
      const receipt = await forAccount(recipient).request<{ status?: string; blockHash?: string } | null>("eth_getTransactionReceipt", [tx.hash]);
      if (receipt?.status !== "0x1" || lower(receipt.blockHash ?? "") !== hashes.get(number)) continue;
      result.transfers.push({
        txHash: lower(tx.hash),
        logIndex: -1,
        recipient,
        sender: lower(tx.from),
        asset: "ETH",
        rawAmount: value.toString(),
        displayAmount: formatUnits(value, 18),
        displayAsset: "ETH",
        blockNumber: number.toString(),
        blockHash: hashes.get(number)!,
        followed: true,
      });
    }
  }

  // Effective followed tokens via shared mergeFollowed(chainId, cfg).
  const merged = mergeFollowed(chain.chainId, {
    added: (req.addedTokens ?? []).map((a) => ({
      chainId: chain.chainId,
      address: a.address,
      symbol: a.symbol ?? null,
      decimals: a.decimals ?? null,
    })),
    removed: (req.removedTokens ?? []).map((address) => ({ chainId: chain.chainId, address })),
  });
  const followedTokens = new Map<string, { symbol: string; decimals: number | null }>(
    merged.map((t) => [t.address, { symbol: t.symbol, decimals: t.decimals }]),
  );
  const contacts = req.contacts?.length ? req.contacts : undefined;

  // ERC-20: the existing log pipeline, incoming direction only.
  let unlistedBatch = 0;
  const unlistedByTx = new Map<string, number>();
  for (const a of scanning) {
    const start = a.cursor.number + 1n > from ? a.cursor.number + 1n : from;
    if (start > to) continue;
    const logOpts = { direction: "in" as const, ...(contacts ? { contacts } : {}) };
    let transfers;
    try {
      ({ transfers } = await getTransferLogs({ rpc: forAccount(a.address), chain }, a.address, start, to, logOpts));
    } catch (e) {
      // A spam block can overflow even a 1-block unfiltered eth_getLogs; retry filtered to followed tokens.
      if (!isRangeTooLargeError(e) || followedTokens.size === 0) throw e;
      ({ transfers } = await getTransferLogs({ rpc: forAccount(a.address), chain }, a.address, start, to, {
        ...logOpts,
        tokenAddresses: [...followedTokens.keys()],
      }));
    }
    for (const t of transfers) {
      if (
        t.type !== "erc20" ||
        t.direction !== "in" ||
        lower(t.token) === SYSTEM_ADDRESS ||
        t.flags.some((f) => SPAM_FLAGS.has(f)) ||
        BigInt(t.rawAmount) <= 0n
      ) {
        continue;
      }
      const tokenAddr = lower(t.token);
      const followedEntry = followedTokens.get(tokenAddr);
      const followed = followedEntry !== undefined;
      if (!followed) {
        const txKey = lower(t.txHash);
        const perTx = unlistedByTx.get(txKey) ?? 0;
        if (unlistedBatch >= MAX_UNLISTED_PER_BATCH || perTx >= MAX_UNLISTED_PER_TX) continue;
        unlistedBatch++;
        unlistedByTx.set(txKey, perTx + 1);
      }
      const at = BigInt(t.blockNumber);
      if ((hashes.get(at) ?? (await header(at)).hash) !== lower(t.blockHash)) throw new ReorgDuringScanError();
      const decimals = followedEntry?.decimals ?? findKnownToken(chain.chainId, tokenAddr)?.decimals ?? null;
      result.transfers.push({
        txHash: lower(t.txHash),
        logIndex: t.logIndex,
        recipient: lower(t.to),
        sender: lower(t.from),
        asset: tokenAddr,
        rawAmount: t.rawAmount,
        displayAmount: decimals !== null ? formatUnits(BigInt(t.rawAmount), decimals) : t.rawAmount,
        displayAsset: followedEntry ? followedEntry.symbol : shortAddr(t.token),
        blockNumber: t.blockNumber,
        blockHash: lower(t.blockHash),
        followed,
      });
    }
  }

  for (const a of scanning) {
    if (a.cursor.number < to) result.cursors.push({ address: lower(a.address), number: to.toString(), hash: hashes.get(to)! });
  }
  return result;
}

/** Parses `internal.chain.scan` params (from Rust). */
export function parseScanRequest(p: Record<string, unknown>): ScanRequest {
  const accounts = p.accounts;
  if (!Array.isArray(accounts) || accounts.length > 500) throw new Error("'accounts' must be a list.");
  const point = (c: unknown) => {
    const o = c as { number?: unknown; hash?: unknown };
    if (typeof o?.number !== "string" || !/^(0|[1-9][0-9]{0,18})$/.test(o.number) || typeof o.hash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(o.hash)) {
      throw new Error("Invalid block checkpoint.");
    }
    return { number: BigInt(o.number), hash: o.hash as Hex };
  };
  const verify = Array.isArray(p.verify) ? p.verify.slice(0, 100).map(point) : [];
  let quietMaxBlocks: number | undefined;
  if (p.quietMaxBlocks !== undefined && p.quietMaxBlocks !== null) {
    const q = Number(p.quietMaxBlocks);
    if (!Number.isInteger(q) || q < 1 || q > 2000) throw new Error("quietMaxBlocks must be 1-2000.");
    quietMaxBlocks = q;
  }
  const addrHex = (v: unknown, label: string): Address => {
    if (typeof v !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(v)) throw new Error(`Invalid ${label} address.`);
    return getAddress(v);
  };
  const addedTokens = Array.isArray(p.addedTokens)
    ? p.addedTokens.slice(0, 200).map((t) => {
        const o = t as { address?: unknown; symbol?: unknown; decimals?: unknown };
        const decimals = o.decimals === undefined || o.decimals === null ? undefined : Number(o.decimals);
        if (decimals !== undefined && (!Number.isInteger(decimals) || decimals < 0 || decimals > 36)) {
          throw new Error("Invalid token decimals.");
        }
        return {
          address: addrHex(o?.address, "token"),
          ...(typeof o?.symbol === "string" && cleanSymbol(o.symbol) ? { symbol: cleanSymbol(o.symbol) } : {}),
          ...(decimals !== undefined ? { decimals } : {}),
        };
      })
    : undefined;
  const removedTokens = Array.isArray(p.removedTokens)
    ? p.removedTokens.slice(0, 200).map((a) => addrHex(a, "token"))
    : undefined;
  const contacts = Array.isArray(p.contacts)
    ? p.contacts.slice(0, 500).map((a) => addrHex(a, "contact"))
    : undefined;
  return {
    accounts: accounts.map((a) => {
      const o = a as { address?: unknown; cursor?: unknown };
      return { address: addrHex(o?.address, "account"), cursor: o.cursor === null || o.cursor === undefined ? null : point(o.cursor) };
    }),
    maxBlocks: Number(p.maxBlocks),
    ...(quietMaxBlocks !== undefined ? { quietMaxBlocks } : {}),
    reorgDepth: Number(p.reorgDepth),
    verify,
    ...(addedTokens ? { addedTokens } : {}),
    ...(removedTokens ? { removedTokens } : {}),
    ...(contacts ? { contacts } : {}),
  };
}
