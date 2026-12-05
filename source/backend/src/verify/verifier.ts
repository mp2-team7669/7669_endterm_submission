// @pipeline verified-reads
/**
 * Answers the JSON-RPC methods the wallet acts on from proofs, not from an RPC provider's word:
 *
 *   eth_blockNumber, eth_getBlockByNumber/ByHash      headers verified by the consensus client
 *   eth_getTransactionReceipt, eth_getTransactionByHash   verified by the consensus client
 *   eth_getBalance, eth_getTransactionCount,           one eth_getProof checked against the verified
 *   eth_getCode, eth_getStorageAt                       header's state root (state.ts)
 *   eth_call                                           our EVM on proven state (evm.ts)
 *
 * "latest" means the newest verified header (refreshed in the background, at most `maxHeadAgeMs`
 * old when used). `eth_getTransactionCount(…, "pending")` can't be proven: it is the larger of the
 * proven count at the latest header and the RPC's pending count, so a provider can only make it higher
 * (a stuck send), never reuse a nonce already on chain.
 *
 * Anything it can't prove throws a VerifyError; it never returns an unproven answer. The bridge
 * decides what a failure means (verifiedFetch.ts).
 */
import { Common, Sepolia } from "@ethereumjs/common";
import { createAddressFromString } from "@ethereumjs/util";
import { bytesToHex, getAddress, hexToBigInt, hexToBytes, isAddress, keccak256, numberToHex, pad, recoverTransactionAddress, type Hex, type TransactionSerialized, type TransactionSerializedLegacy } from "viem";
import { z } from "zod";
import type { Consensus } from "./consensus";
import { type CallRequest, DELEGATION_MARKER, type ProofProvider, toVerifiedHeader, type VerifiedHeader, verifiedCall } from "./evm";
import { checkBlock, encodeHeader, encodeTx, txSchema } from "./rawBlock";
import { proveReceipt } from "./receipts";
import { createRecall, type Recall } from "./recall";
import { type BlockStore, type CodeCache, newBlockStore, ProvenState } from "./state";

export class VerifyError extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}
/** An eth_call that reverted in our EVM; the bridge answers it as the RPC would (code 3). */
export class VerifiedRevert extends Error {
  constructor(readonly data: Hex) {
    super("execution reverted");
  }
}

/** eth_chainId is not here: it is the RPC's own claim, which the bridge checks (verifyChain) before every read. */
export const VERIFIED_METHODS = new Set([
  "eth_blockNumber", "eth_getBlockByNumber", "eth_getBlockByHash", "eth_getTransactionReceipt",
  "eth_getTransactionByHash", "eth_getBalance", "eth_getTransactionCount", "eth_getCode", "eth_getStorageAt", "eth_call",
]);

export interface VerifierOptions {
  consensus: Consensus;
  proofs: ProofProvider;
  codeCache: CodeCache;
  /** The RPC's own answer, for the one unprovable input (the pending nonce). */
  upstream: (method: string, params: unknown[]) => Promise<unknown>;
  /** What each kind of call touched last time (default: memory only). */
  recall?: Recall;
  /** Listed contracts and tokens: calls naming only these may be remembered on disk. */
  publicAddresses?: ReadonlySet<string>;
  now?: () => number;
}

export interface VerifyStatus {
  head: { number: string; ageMs: number } | null;
  verified: number;
  failed: number;
  lastFailure: string | null;
  /** Per method: answers proven, and reads that couldn't be (with the last reason, hex values cut out). */
  byMethod: Record<string, { verified: number; failed: number; lastFailure?: string }>;
}

const hex = z.string().regex(/^0x[0-9a-fA-F]*$/).transform((v): Hex => `0x${v.slice(2)}`);
const callSchema = z.object({
  from: hex.optional(), to: hex, data: hex.optional(), input: hex.optional(), value: hex.optional(), gas: hex.optional(),
});
const hash32 = z.string().regex(/^0x[0-9a-fA-F]{64}$/);
const NAMED = new Set(["latest", "pending", "safe", "finalized", "earliest"]);
/** A "latest" header older than this is refreshed before use. */
const maxHeadAgeMs = 75_000;
/** How long a proven "finalized" or "safe" header is reused. */
const NAMED_TTL_MS = 60_000;
/**
 * Blocks below the verified head proven by hash chain (one batch of headers, then kept): ~25 minutes,
 * past finality (~64–95 blocks) with margin; older ones can't be proven here.
 */
const RECENT_BLOCKS = 128n;
/** EIP-2935 (Prague): the last 8191 block hashes in this contract's storage, slot = number % 8191. */
const HISTORY_CONTRACT: Hex = "0x0000F90827F1C53a10cb7A02335B175320002935";
const HISTORY_SLOTS = 8191n;
/** How far back history proofs go (and so any proof): the contract's window, less a margin for the head moving on. */
export const HISTORY_REACH = 8_000n;
/** Block hashes proven per history proof (one eth_getProof, ~125 kB). */
const HISTORY_BATCH = 32n;
const ZERO_HASH = `0x${"00".repeat(32)}`;

export function createVerifier(opts: VerifierOptions) {
  const now = opts.now ?? Date.now;
  const common = new Common({ chain: Sepolia });
  const recall = opts.recall ?? createRecall();
  /** Proven accounts and slots per state root; the newest two blocks are kept. */
  const stores = new Map<string, BlockStore>();
  function storeFor(h: VerifiedHeader): BlockStore {
    let store = stores.get(h.stateRoot);
    if (!store) {
      store = newBlockStore();
      stores.set(h.stateRoot, store);
      for (const root of stores.keys()) {
        if (stores.size <= 2) break;
        stores.delete(root);
      }
    }
    return store;
  }
  /** Verified headers by number, with the block JSON Colibri verified (returned as is). */
  const headers = new Map<bigint, { header: VerifiedHeader; raw: unknown }>();
  let head: { header: VerifiedHeader; at: number } | null = null;
  const named = new Map<string, { header: VerifiedHeader; at: number }>();
  /** Transaction and receipt answers for the current head (a status check asks each twice). */
  const statusMemo = new Map<string, Promise<unknown>>();
  /** Older block hashes proven from the EIP-2935 history contract, by number. */
  const historic = new Map<bigint, Hex>();
  /** Proven receipts by transaction and block hash (a reorg moves it to another key). */
  const receipts = new Map<string, Record<string, unknown>>();
  let statusHead: bigint | null = null;
  let refreshing: Promise<VerifiedHeader> | null = null;
  const counts = { verified: 0, failed: 0, lastFailure: null as string | null };
  const byMethod = new Map<string, { verified: number; failed: number; lastFailure?: string }>();
  const methodCount = (m: string) => {
    let c = byMethod.get(m);
    if (!c) byMethod.set(m, (c = { verified: 0, failed: 0 }));
    return c;
  };

  function remember(raw: unknown): VerifiedHeader {
    const header = toVerifiedHeader(raw);
    headers.set(header.number, { header, raw });
    for (const n of headers.keys()) {
      if (headers.size <= 300) break;
      if (n === head?.header.number) continue;
      headers.delete(n);
    }
    return header;
  }

  /**
   * Why the last read failed, for network.health: the method and the error's text with every hex value
   * of 4 bytes or more (addresses, hashes, slots) cut out, so no account appears.
   */
  function noteFailure(where: string, e: unknown) {
    counts.failed++;
    const text = (e instanceof VerifyError ? e.reason : e instanceof Error ? e.message : String(e)).replace(/0x[0-9a-fA-F]{8,}/g, "0x…").slice(0, 200);
    counts.lastFailure = `${where}: ${text}`;
    const c = methodCount(where);
    c.failed++;
    c.lastFailure = text;
  }

  /** The newest verified header, refreshed through the consensus client. */
  function refreshHead(): Promise<VerifiedHeader> {
    refreshing ??= (async () => {
      try {
        const h = remember(await opts.consensus.request("eth_getBlockByNumber", ["latest", false]));
        if (!head || h.number >= head.header.number) head = { header: h, at: now() };
        return head.header;
      } catch (e) {
        noteFailure("head", e);
        throw e;
      } finally {
        refreshing = null;
      }
    })();
    return refreshing;
  }

  async function latest(): Promise<VerifiedHeader> {
    if (head && now() - head.at <= maxHeadAgeMs) return head.header;
    return refreshHead();
  }

  async function headerAt(tag: unknown): Promise<VerifiedHeader> {
    if (tag === undefined || tag === "latest" || tag === "pending") return latest();
    if (typeof tag !== "string") throw new VerifyError("Only block numbers and tags can be verified.");
    if (NAMED.has(tag)) {
      // "finalized" and "safe" move every few minutes: proven again at most once a minute
      const kept = named.get(tag);
      if (kept && now() - kept.at <= NAMED_TTL_MS) return kept.header;
      const header = remember(await opts.consensus.request("eth_getBlockByNumber", [tag, false]));
      named.set(tag, { header, at: now() });
      return header;
    }
    if (!/^0x[0-9a-fA-F]+$/.test(tag)) throw new VerifyError("That block can't be verified.");
    const n = hexToBigInt(`0x${tag.slice(2)}`);
    const known = headers.get(n)?.header;
    if (known) return known;
    const top = await latest();
    if (n < top.number && top.number - n <= RECENT_BLOCKS) return chainBack(top, n);
    if (n < top.number) {
      const hash = await historicHash(top, n);
      const [raw] = await opts.proofs.batch([{ method: "eth_getBlockByNumber", params: [numberToHex(n), false] }]);
      if (keccak256(encodeHeader(raw)).toLowerCase() !== hash) throw new VerifyError("An old block doesn't match its proven hash.");
      return remember(raw);
    }
    return remember(await opts.consensus.request("eth_getBlockByNumber", [numberToHex(n), false]));
  }

  /**
   * The hash of an older block (up to ~27 h), from the EIP-2935 history contract's storage, proven
   * against the verified head's state root: slot n % 8191 holds block n's hash. One proof covers the
   * next HISTORY_BATCH blocks too (a scanner catching up asks for them in order). Older than the
   * contract's window: refused; the light client only follows the chain forwards ("cannot sync
   * backwards"), so asking it would only waste a request. A display read falls back, labelled.
   */
  let historicBusy: Promise<void> | null = null;
  async function historicHash(top: VerifiedHeader, n: bigint): Promise<Hex> {
    if (top.number - n > HISTORY_REACH) throw new VerifyError("Blocks this old can't be verified here.");
    while (historicBusy) await historicBusy.catch(() => {});
    const kept = historic.get(n);
    if (kept) return kept;
    const load = (async () => {
      const numbers: bigint[] = [];
      for (let k = n; k < top.number && k < n + HISTORY_BATCH; k++) if (!historic.has(k)) numbers.push(k);
      const slot = (k: bigint) => pad(numberToHex(k % HISTORY_SLOTS), { size: 32 });
      const state = stateAt(top);
      const [proof] = await opts.proofs.batch([{ method: "eth_getProof", params: [HISTORY_CONTRACT, numbers.map(slot), numberToHex(top.number)] }]);
      await state.accept(HISTORY_CONTRACT, proof);
      for (const k of numbers) {
        const value = await state.getStorage(createAddressFromString(HISTORY_CONTRACT), hexToBytes(slot(k)));
        const hash = pad(bytesToHex(value), { size: 32 }).toLowerCase();
        if (hash !== ZERO_HASH) historic.set(k, `0x${hash.slice(2)}`);
      }
      for (const k of historic.keys()) {
        if (historic.size <= 4_096) break;
        historic.delete(k);
      }
    })();
    historicBusy = load.then(() => undefined, () => undefined);
    try {
      await load;
    } finally {
      historicBusy = null;
    }
    const hash = historic.get(n);
    if (!hash) throw new VerifyError("An old block's hash isn't in the chain's history.");
    return hash;
  }

  /** A block with full transactions: its header proven, its transactions and withdrawals rebuilding the roots. */
  async function fullBlock(hash: Hex): Promise<unknown> {
    const [raw] = await opts.proofs.batch([{ method: "eth_getBlockByHash", params: [hash, true] }]);
    try {
      await checkBlock(raw, hash);
    } catch (e) {
      throw new VerifyError(e instanceof Error ? e.message : "The block couldn't be checked.");
    }
    return raw;
  }

  /**
   * A recent header proven by hash chain, without the light client: the headers from `n` up to the
   * verified head come from the RPC in one batch, and each must hash to its child's parentHash.
   */
  async function chainBack(top: VerifiedHeader, n: bigint): Promise<VerifiedHeader> {
    const numbers: bigint[] = [];
    for (let k = top.number - 1n; k >= n; k--) if (!headers.has(k)) numbers.push(k);
    const raws = await opts.proofs.batch(numbers.map((k) => ({ method: "eth_getBlockByNumber", params: [numberToHex(k), false] })));
    const byNumber = new Map(numbers.map((k, i) => [k, raws[i]]));
    let child = headers.get(top.number)?.raw;
    if (child === undefined) {
      const [topRaw] = await opts.proofs.batch([{ method: "eth_getBlockByNumber", params: [numberToHex(top.number), false] }]);
      if (keccak256(encodeHeader(topRaw)).toLowerCase() !== top.hash.toLowerCase()) {
        throw new VerifyError("A recent block doesn't chain to the verified head.");
      }
      child = topRaw;
    }
    for (let k = top.number - 1n; k >= n; k--) {
      const parentHash = z.object({ parentHash: hex }).parse(child).parentHash.toLowerCase();
      const cached = headers.get(k);
      // Consensus-returned headers may omit post-upgrade execution fields (e.g. slotNumber) that
      // encodeHeader requires; their consensus-proven hash still binds them to child.parentHash.
      if (cached && cached.header.hash.toLowerCase() === parentHash) {
        child = cached.raw;
        continue;
      }
      const raw = !cached
        ? byNumber.get(k)
        : (await opts.proofs.batch([{ method: "eth_getBlockByNumber", params: [numberToHex(k), false] }]))[0];
      if (keccak256(encodeHeader(raw)).toLowerCase() !== parentHash) throw new VerifyError("A recent block doesn't chain to the verified head.");
      remember(raw);
      child = raw;
    }
    const proven = headers.get(n)?.header;
    if (!proven) throw new VerifyError("A recent block couldn't be proven.");
    return proven;
  }

  const stateAt = (h: VerifiedHeader) =>
    new ProvenState(h, common, {
      getProof: async (address, slots, block) => (await opts.proofs.batch([{ method: "eth_getProof", params: [address, slots, block] }]))[0],
      getCode: async (address, block) => hex.parse((await opts.proofs.batch([{ method: "eth_getCode", params: [address, block] }]))[0]),
    }, opts.codeCache, undefined, storeFor(h));

  /** One answer per question per verified head; failures are not kept. */
  async function memo(key: string, f: () => Promise<unknown>): Promise<unknown> {
    const at = (await latest()).number;
    if (at !== statusHead) {
      statusMemo.clear();
      statusHead = at;
    }
    let kept = statusMemo.get(key);
    if (!kept) {
      kept = f();
      statusMemo.set(key, kept);
      kept.catch(() => statusMemo.delete(key));
    }
    return kept;
  }

  function txHash(v: unknown): Hex {
    const h = hash32.safeParse(v);
    if (!h.success) throw new VerifyError("That hash can't be verified.");
    return `0x${h.data.slice(2).toLowerCase()}`;
  }

  /**
   * A transaction by hash, without a light-client proof (which takes ~10 s and can't cover a pending
   * transaction at all). The RPC's answer must re-encode to exactly this hash and its signature must
   * recover to its `from`, which proves every signed field (nonce, sender, recipient, value, data).
   * If the RPC says it is in a block we have verified, the sender's proven nonce at the verified head
   * must have moved past it; a block newer than our head is reported as pending until we catch up.
   * Not proven: which block (only that a transaction with this sender and nonce is in one), and that
   * it is this transaction rather than another the same key signed with the same nonce (PAWS never
   * signs two).
   */
  async function provenTransaction(hash: Hex): Promise<Record<string, unknown> | null> {
    const raw = await opts.upstream("eth_getTransactionByHash", [hash]);
    if (raw === null || raw === undefined) return null;
    const parsed = txSchema.safeParse(raw);
    if (!parsed.success) throw new VerifyError("The RPC's transaction is malformed.");
    const tx = parsed.data;
    const encoded = encodeTx(tx);
    if (keccak256(encoded).toLowerCase() !== hash) throw new VerifyError("The RPC's transaction doesn't match its hash.");
    const from = z.object({ from: hex }).safeParse(raw);
    if (!from.success || (await recoverTransactionAddress({ serializedTransaction: serialized(encoded) })).toLowerCase() !== from.data.from.toLowerCase()) {
      throw new VerifyError("The RPC's transaction isn't signed by its sender.");
    }
    const blockNumber = z.object({ blockNumber: hex }).safeParse(raw);
    if (!blockNumber.success) return parsed.data; // pending
    const head = await latest();
    const pending = { ...parsed.data, blockHash: null, blockNumber: null, transactionIndex: null };
    if (hexToBigInt(blockNumber.data.blockNumber) > head.number) return pending;
    const proven = (await stateAt(head).proven(getAddress(from.data.from))).nonce;
    if (proven <= hexToBigInt(tx.nonce)) throw new VerifyError("The RPC says the transaction is in a block, but the chain's state says it isn't.");
    return parsed.data;
  }

  /**
   * The receipt of a transaction proven above, proven from its block (receipts.ts): the block's
   * transactions and receipts must rebuild the verified header's two roots, so the status, gas used
   * and logs are the chain's. Once per transaction and block (one round trip, ~200 kB); the RPC's own
   * receipt is never used.
   */
  async function provenReceipt(hash: Hex): Promise<unknown> {
    const tx = await provenTransaction(hash);
    if (!tx || tx.blockNumber === null || tx.blockNumber === undefined) return null;
    const t = z.object({ from: hex, blockNumber: hex, blockHash: hex }).parse(tx);
    const header = await headerAt(t.blockNumber);
    if (header.hash.toLowerCase() !== t.blockHash.toLowerCase()) throw new VerifyError("The transaction's block isn't the chain's block at that height.");
    const key = `${hash}@${header.hash.toLowerCase()}`;
    const kept = receipts.get(key);
    if (kept) return kept;
    const [rawBlock, rawReceipts] = await opts.proofs.batch([
      { method: "eth_getBlockByHash", params: [header.hash, true] },
      { method: "eth_getBlockReceipts", params: [header.hash] },
    ]);
    let receipt: Record<string, unknown>;
    try {
      receipt = await proveReceipt(header, rawBlock, rawReceipts, hash);
    } catch (e) {
      throw new VerifyError(e instanceof Error ? e.message : "The receipt couldn't be proven.");
    }
    // fields outside the receipts trie come from what is proven: the sender and the block
    const proven = { ...receipt, from: t.from, blockHash: header.hash, blockNumber: numberToHex(header.number) };
    receipts.set(key, proven);
    for (const k of receipts.keys()) {
      if (receipts.size <= 64) break;
      receipts.delete(k);
    }
    return proven;
  }

  /**
   * eth_call's state overrides, accepted only as "this account delegated to that contract" (EIP-7702
   * code markers): a batch's first transaction sets the delegation, so it is simulated as if set.
   * Any other override can't be verified.
   */
  function delegationOverrides(raw: unknown): Map<string, Hex> | null {
    if (raw === undefined) return null;
    const parsed = z.record(z.string(), z.object({ code: hex }).strict()).safeParse(raw);
    if (!parsed.success) throw new VerifyError("Calls with state overrides can't be verified.");
    const out = new Map<string, Hex>();
    for (const [a, { code }] of Object.entries(parsed.data)) {
      if (!isAddress(a) || !DELEGATION_MARKER.test(code)) throw new VerifyError("Calls with state overrides can't be verified.");
      out.set(a.toLowerCase(), code);
    }
    return out;
  }

  function address(v: unknown): Hex {
    if (typeof v !== "string" || !isAddress(v)) throw new VerifyError("That address can't be verified.");
    return getAddress(v);
  }

  async function answer(method: string, params: unknown[]): Promise<unknown> {
    switch (method) {
      case "eth_blockNumber":
        return numberToHex((await latest()).number);
      case "eth_getBlockByNumber": {
        const [tag, full] = params;
        // an old full block: its proven hash is enough to check the whole block in one fetch
        const n = typeof tag === "string" && /^0x[0-9a-fA-F]+$/.test(tag) ? hexToBigInt(`0x${tag.slice(2)}`) : null;
        if (full === true && n !== null && !headers.has(n)) {
          const top = await latest();
          if (n < top.number && top.number - n > RECENT_BLOCKS) return fullBlock(await historicHash(top, n));
        }
        const h = await headerAt(tag);
        return full === true ? fullBlock(h.hash) : headers.get(h.number)?.raw;
      }
      case "eth_getBlockByHash": {
        const hash = txHash(params[0]);
        // the RPC says which height; the hash chain says whether that height holds this block
        const [raw] = await opts.proofs.batch([{ method: "eth_getBlockByHash", params: [hash, false] }]);
        if (raw === null || raw === undefined) return null;
        const h = await headerAt(z.object({ number: hex }).parse(raw).number);
        if (h.hash.toLowerCase() !== hash) throw new VerifyError("That block isn't the chain's block at its height.");
        return params[1] === true ? fullBlock(h.hash) : headers.get(h.number)?.raw;
      }
      case "eth_getTransactionByHash":
        return memo(`tx ${txHash(params[0])}`, () => provenTransaction(txHash(params[0])));
      case "eth_getTransactionReceipt":
        return memo(`receipt ${txHash(params[0])}`, () => provenReceipt(txHash(params[0])));
      case "eth_getBalance":
        return numberToHex((await stateAt(await headerAt(params[1])).proven(address(params[0]))).balance);
      case "eth_getTransactionCount": {
        const who = address(params[0]);
        const proven = (await stateAt(await headerAt(params[1])).proven(who)).nonce;
        if (params[1] !== "pending") return numberToHex(proven);
        const claimed = hex.safeParse(await opts.upstream(method, [who, "pending"]));
        const pending = claimed.success ? hexToBigInt(claimed.data) : 0n;
        return numberToHex(pending > proven ? pending : proven);
      }
      case "eth_getCode":
        return bytesToHex(await stateAt(await headerAt(params[1])).getCode(createAddressFromString(address(params[0]))));
      case "eth_getStorageAt": {
        const slot = hash32.or(z.string().regex(/^0x[0-9a-fA-F]{1,63}$/)).safeParse(params[1]);
        if (!slot.success) throw new VerifyError("That storage slot can't be verified.");
        const value = await stateAt(await headerAt(params[2])).getStorage(createAddressFromString(address(params[0])), hexToBytes(pad(`0x${slot.data.slice(2)}`, { size: 32 })));
        return pad(bytesToHex(value), { size: 32 });
      }
      case "eth_call": {
        const c = callSchema.safeParse(params[0]);
        if (!c.success) throw new VerifyError("That call can't be verified.");
        const delegations = delegationOverrides(params[2]);
        const call: CallRequest = {
          ...(delegations ? { delegations } : {}),
          to: address(c.data.to),
          ...(c.data.from ? { from: address(c.data.from) } : {}),
          ...(c.data.data ?? c.data.input ? { data: c.data.data ?? c.data.input } : {}),
          ...(c.data.value ? { value: hexToBigInt(c.data.value) } : {}),
          ...(c.data.gas ? { gas: hexToBigInt(c.data.gas) } : {}),
        };
        const header = await headerAt(params[1]);
        const r = await verifiedCall(header, call, { proofs: opts.proofs, codeCache: opts.codeCache, recall, store: storeFor(header), ...(opts.publicAddresses ? { publicAddresses: opts.publicAddresses } : {}) });
        if (r.reverted) throw new VerifiedRevert(r.returnData);
        return r.returnData;
      }
      default:
        throw new VerifyError(`${method} is not verified by this wallet.`);
    }
  }

  return {
    /** The proven answer, or throws (VerifyError, VerifiedRevert, or the underlying failure). */
    async request(method: string, params: unknown[]): Promise<unknown> {
      try {
        const result = await answer(method, params);
        counts.verified++;
        methodCount(method).verified++;
        return result;
      } catch (e) {
        if (!(e instanceof VerifiedRevert)) noteFailure(method, e);
        throw e;
      }
    },
    /** Proves the newest header now (the background refresh). */
    refreshHead,
    /** The newest verified header, proven again first if it is older than `maxAgeMs` (before a swap sets its minimum output). */
    async fresh(maxAgeMs: number): Promise<VerifiedHeader> {
      if (head && now() - head.at <= maxAgeMs) return head.header;
      return refreshHead();
    },
    /** The block number of the newest verified header, if any (a cached quote is valid only while it holds). */
    headNumber: (): bigint | null => head?.header.number ?? null,
    /** How old the newest verified header is, in ms. */
    headAgeMs: (): number | null => (head ? now() - head.at : null),
    status(): VerifyStatus {
      return {
        head: head ? { number: head.header.number.toString(), ageMs: now() - head.at } : null,
        verified: counts.verified,
        failed: counts.failed,
        lastFailure: counts.lastFailure,
        byMethod: Object.fromEntries(byMethod),
      };
    },
  };
}
export type Verifier = ReturnType<typeof createVerifier>;

/** viem's type for a signed transaction: typed ones by their prefix; legacy is a brand that can only be asserted. */
function serialized(h: Hex): TransactionSerialized {
  const body = h.slice(4);
  if (h.startsWith("0x01")) return `0x01${body}`;
  if (h.startsWith("0x02")) return `0x02${body}`;
  if (h.startsWith("0x03")) return `0x03${body}`;
  if (h.startsWith("0x04")) return `0x04${body}`;
  return h as TransactionSerializedLegacy;
}


