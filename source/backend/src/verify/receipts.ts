// @pipeline verified-reads
/**
 * A transaction's receipt proven from its block, without the light client: the block's transactions
 * must rebuild its transactionsRoot (which places this transaction at its index), and the block's
 * receipts must rebuild its receiptsRoot (which proves the receipt at that index). Both roots come from
 * a verified header, so the RPC can't change a receipt's status, gas used or logs, or point at another
 * transaction, without the roots failing.
 */
import { keccak256, toRlp, type Hex } from "viem";
import { z } from "zod";
import { encodeTx, q, trieRoot, txSchema } from "./rawBlock";

type Rlp = Hex | Rlp[];
const hex = z.string().regex(/^0x[0-9a-fA-F]*$/).transform((v): Hex => `0x${v.slice(2)}`);
const receiptSchema = z.looseObject({
  type: hex,
  status: hex,
  cumulativeGasUsed: hex,
  logsBloom: hex,
  logs: z.array(z.object({ address: hex, topics: z.array(hex), data: hex })),
  transactionIndex: hex,
  transactionHash: hex,
  gasUsed: hex,
});
type Receipt = z.infer<typeof receiptSchema>;

/** A receipt as the receipts trie holds it: [status, cumulative gas, bloom, logs], typed ones prefixed. */
function encodeReceipt(r: Receipt): Hex {
  const fields: Rlp[] = [q(r.status), q(r.cumulativeGasUsed), r.logsBloom, r.logs.map((l): Rlp => [l.address, l.topics, l.data])];
  const type = Number(r.type);
  const body = toRlp(fields);
  return type === 0 ? body : `0x${type.toString(16).padStart(2, "0")}${body.slice(2)}`;
}

export interface BlockRoots {
  hash: Hex;
  transactionsRoot: Hex;
  receiptsRoot: Hex;
}

/**
 * The receipt of `txHash`, proven against the block's roots. `block` is eth_getBlockByHash with full
 * transactions; `receipts` is eth_getBlockReceipts. Throws if either doesn't rebuild its root, or the
 * transaction isn't in the block. Fields outside the trie (from, effectiveGasPrice) are the RPC's.
 */
export async function proveReceipt(roots: BlockRoots, rawBlock: unknown, rawReceipts: unknown, txHash: Hex): Promise<Record<string, unknown>> {
  const block = z.looseObject({ hash: hex, transactions: z.array(txSchema) }).parse(rawBlock);
  if (block.hash.toLowerCase() !== roots.hash.toLowerCase()) throw new Error("The RPC returned another block.");
  const encodedTxs = block.transactions.map(encodeTx);
  if ((await trieRoot(encodedTxs)).toLowerCase() !== roots.transactionsRoot.toLowerCase()) {
    throw new Error("The block's transactions don't match its transactions root.");
  }
  const index = encodedTxs.findIndex((t) => keccak256(t).toLowerCase() === txHash.toLowerCase());
  if (index < 0) throw new Error("The transaction is not in that block.");

  const receipts = z.array(receiptSchema).parse(rawReceipts);
  if (receipts.length !== encodedTxs.length) throw new Error("The block's receipts don't match its transactions.");
  const ordered = [...receipts].sort((a, b) => Number(BigInt(a.transactionIndex) - BigInt(b.transactionIndex)));
  if (ordered.some((r, i) => BigInt(r.transactionIndex) !== BigInt(i))) throw new Error("The block's receipts are out of order.");
  if ((await trieRoot(ordered.map(encodeReceipt))).toLowerCase() !== roots.receiptsRoot.toLowerCase()) {
    throw new Error("The block's receipts don't match its receipts root.");
  }
  const mine = ordered[index];
  if (!mine) throw new Error("The block's receipts don't match its transactions.");
  const before = index === 0 ? 0n : BigInt(ordered[index - 1]?.cumulativeGasUsed ?? "0x0");
  if (mine.transactionHash.toLowerCase() !== txHash.toLowerCase() || BigInt(mine.gasUsed) !== BigInt(mine.cumulativeGasUsed) - before) {
    throw new Error("The receipt doesn't match its transaction.");
  }
  return mine;
}
