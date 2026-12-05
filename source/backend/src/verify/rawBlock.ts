// @pipeline verified-reads
/**
 * `debug_getRawBlock` rebuilt from standard JSON-RPC (eth_getBlockByHash with full transactions), so
 * the consensus client never needs corpus.core's prover or a debug-enabled node. The rebuild checks
 * itself against the block's own commitments before use: keccak(header) must equal the block hash,
 * the transactions trie root must equal transactionsRoot, and the withdrawals trie root must equal
 * withdrawalsRoot. A provider that edits the block gets a mismatch, never a wrong block. (The consensus
 * client then checks the block hash against the beacon chain itself.)
 */
import { Trie } from "@ethereumjs/trie";
import { bytesToHex, hexToBytes, keccak256, toRlp, type Hex } from "viem";
import { z } from "zod";

type Rlp = Hex | Rlp[];
const hex = z.string().regex(/^0x[0-9a-fA-F]*$/).transform((v): Hex => `0x${v.slice(2)}`);
const opt = hex.optional().nullable();
export const txSchema = z.looseObject({
  type: hex, nonce: hex, gas: hex, value: hex, input: hex, r: hex, s: hex, to: opt, chainId: opt, gasPrice: opt, v: opt, yParity: opt,
  maxPriorityFeePerGas: opt, maxFeePerGas: opt, maxFeePerBlobGas: opt, blobVersionedHashes: z.array(hex).optional(),
  accessList: z.array(z.object({ address: hex, storageKeys: z.array(hex) })).optional(),
  authorizationList: z.array(z.object({ chainId: hex, address: hex, nonce: hex, yParity: opt, v: opt, r: hex, s: hex })).optional(),
});
const blockSchema = z.looseObject({
  hash: hex, transactionsRoot: hex, withdrawalsRoot: opt,
  transactions: z.array(txSchema),
  withdrawals: z.array(z.object({ index: hex, validatorIndex: hex, address: hex, amount: hex })).optional(),
});
export type Tx = z.infer<typeof txSchema>;

export const q = (h: Hex | null | undefined): Hex => {
  if (h === undefined || h === null) throw new Error("The block is missing a number field.");
  const v = BigInt(h);
  if (v === 0n) return "0x";
  const s = v.toString(16);
  return `0x${s.length % 2 ? `0${s}` : s}`;
};
const b = (h: Hex | null | undefined): Hex => h ?? "0x";
const accessList = (t: Tx): Rlp[] => (t.accessList ?? []).map((e) => [e.address, e.storageKeys]);
const yParity = (t: Tx): Hex => {
  if (t.yParity) return q(t.yParity);
  const v = BigInt(t.v ?? "0x0");
  return q(`0x${(v >= 35n ? (v - 35n) % 2n : v - 27n).toString(16)}`);
};

export function encodeTx(t: Tx): Hex {
  const type = Number(t.type);
  const to = t.to ?? "0x";
  if (type === 0) return toRlp([q(t.nonce), q(t.gasPrice), q(t.gas), to, q(t.value), b(t.input), q(t.v), q(t.r), q(t.s)]);
  const sig = [yParity(t), q(t.r), q(t.s)];
  let fields: Rlp[];
  if (type === 1) fields = [q(t.chainId), q(t.nonce), q(t.gasPrice), q(t.gas), to, q(t.value), b(t.input), accessList(t), ...sig];
  else if (type === 2) fields = [q(t.chainId), q(t.nonce), q(t.maxPriorityFeePerGas), q(t.maxFeePerGas), q(t.gas), to, q(t.value), b(t.input), accessList(t), ...sig];
  else if (type === 3) fields = [q(t.chainId), q(t.nonce), q(t.maxPriorityFeePerGas), q(t.maxFeePerGas), q(t.gas), to, q(t.value), b(t.input), accessList(t), q(t.maxFeePerBlobGas), t.blobVersionedHashes ?? [], ...sig];
  else if (type === 4) {
    const auths = (t.authorizationList ?? []).map((a): Rlp => [q(a.chainId), a.address, q(a.nonce), q(a.yParity ?? a.v), q(a.r), q(a.s)]);
    fields = [q(t.chainId), q(t.nonce), q(t.maxPriorityFeePerGas), q(t.maxFeePerGas), q(t.gas), to, q(t.value), b(t.input), accessList(t), auths, ...sig];
  } else throw new Error(`Transaction type ${type} is not supported.`);
  return `0x${type.toString(16).padStart(2, "0")}${toRlp(fields).slice(2)}`;
}

/** Header fields in fork order (Amsterdam adds blockAccessListHash and slotNumber). */
const HEADER_OPTIONAL: [string, "q" | "b"][] = [
  ["baseFeePerGas", "q"], ["withdrawalsRoot", "b"], ["blobGasUsed", "q"], ["excessBlobGas", "q"], ["parentBeaconBlockRoot", "b"],
  ["requestsHash", "b"], ["blockAccessListHash", "b"], ["slotNumber", "q"],
];
const headerSchema = z.looseObject({
  parentHash: hex, sha3Uncles: hex, miner: hex, stateRoot: hex, transactionsRoot: hex, receiptsRoot: hex, logsBloom: hex,
  difficulty: hex, number: hex, gasLimit: hex, gasUsed: hex, timestamp: hex, extraData: hex, mixHash: hex, nonce: hex,
});

export function encodeHeader(raw: unknown): Hex {
  const h = headerSchema.parse(raw);
  const f: Hex[] = [h.parentHash, h.sha3Uncles, h.miner, h.stateRoot, h.transactionsRoot, h.receiptsRoot, h.logsBloom, q(h.difficulty), q(h.number), q(h.gasLimit), q(h.gasUsed), q(h.timestamp), h.extraData, h.mixHash, h.nonce];
  for (const [key, kind] of HEADER_OPTIONAL) {
    const value = hex.optional().parse(h[key]);
    if (value === undefined) break; // fields are appended in fork order; stop at the first absent one
    f.push(kind === "q" ? q(value) : value);
  }
  return toRlp(f);
}

export async function trieRoot(items: Hex[]): Promise<Hex> {
  const trie = new Trie();
  for (const [i, v] of items.entries()) await trie.put(hexToBytes(toRlp(i === 0 ? "0x" : q(`0x${i.toString(16)}`))), hexToBytes(v));
  return bytesToHex(trie.root());
}

/** The raw block for `blockHash`, or throws if the rebuild doesn't match the block's own commitments. */
export async function rebuildRawBlock(rpc: (method: string, params: unknown[]) => Promise<unknown>, blockHash: Hex): Promise<Hex> {
  const raw = await rpc("eth_getBlockByHash", [blockHash, true]);
  if (!raw) throw new Error("The block was not found.");
  const { header, txs, withdrawals } = await checkBlock(raw, blockHash);
  // Typed transactions are byte strings inside the list; legacy ones are RLP lists embedded as they are.
  const txItems = txs.map((t) => (parseInt(t.slice(2, 4), 16) >= 0xc0 ? t : toRlp(t)));
  return listOf([header, listOf(txItems), toRlp([]), listOf(withdrawals)]);
}

/**
 * A block from the RPC checked against its hash: the header must hash to it, and the full
 * transactions and withdrawals must rebuild the header's roots. Returns their encodings.
 */
export async function checkBlock(raw: unknown, blockHash: Hex): Promise<{ header: Hex; txs: Hex[]; withdrawals: Hex[] }> {
  const blk = blockSchema.parse(raw);
  if (blk.hash.toLowerCase() !== blockHash.toLowerCase()) throw new Error("The RPC returned another block.");
  const header = encodeHeader(raw);
  if (keccak256(header).toLowerCase() !== blockHash.toLowerCase()) throw new Error("The block header does not hash to the block hash.");
  const txs = blk.transactions.map(encodeTx);
  if ((await trieRoot(txs)).toLowerCase() !== blk.transactionsRoot.toLowerCase()) throw new Error("The transactions do not match the block's transactions root.");
  const withdrawals = (blk.withdrawals ?? []).map((w): Hex => toRlp([q(w.index), q(w.validatorIndex), w.address, q(w.amount)]));
  if (blk.withdrawalsRoot && (await trieRoot(withdrawals)).toLowerCase() !== blk.withdrawalsRoot.toLowerCase()) {
    throw new Error("The withdrawals do not match the block's withdrawals root.");
  }
  return { header, txs, withdrawals };
}

/** An RLP list of already-encoded items (toRlp can't embed encoded items as they are). */
function listOf(encoded: Hex[]): Hex {
  const body = encoded.map((x) => x.slice(2)).join("");
  const len = body.length / 2;
  if (len < 56) return `0x${(0xc0 + len).toString(16)}${body}`;
  const l = len.toString(16);
  const lb = l.length % 2 ? `0${l}` : l;
  return `0x${(0xf7 + lb.length / 2).toString(16)}${lb}${body}`;
}
