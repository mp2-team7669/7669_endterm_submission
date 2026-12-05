// @pipeline documents
/**
 * What happened to a sent transaction that is no longer findable by its hash (sped up, cancelled or replaced from
 * another wallet). Spec docs/tasks/document-attachments.md §5, DECISION(doc-speedup-detection).
 *
 * Its nonce tells: once the account's nonce has moved past it, exactly one transaction with that nonce was mined.
 * A binary search on eth_getTransactionCount at block heights finds the block, the block's transactions give the
 * one from this account with this nonce, and it is compared with what was sent:
 *   same      same recipient, value and data (a speed-up): the payment is that transaction
 *   other     anything else (a cancel, another payment)
 *   unmined   the nonce hasn't moved: nothing replaced it (yet)
 *   unknown   not identifiable (history too old for the node, the window too long, an RPC error)
 * Never throws; every read is one RPC call through the caller's client (the bridge runs it on the account's circuit).
 */
import { z } from "zod";
import { fromQuantity, normalizeAddress, toQuantity } from "./encoding";
import type { RpcClient } from "./rpc";

export interface SentTx {
  from: string;
  nonce: bigint;
  to: string;
  value: bigint;
  data: string;
  /** A block at or before the broadcast: the search starts here. */
  fromBlock: bigint;
}

export type Replacement = { kind: "same" | "other"; hash: string } | { kind: "unmined" } | { kind: "unknown" };

/** Longest window searched (about 7 hours of Sepolia blocks); older payments are not identifiable. */
export const MAX_REPLACEMENT_WINDOW = 2048n;

export async function findReplacement(rpc: RpcClient, sent: SentTx): Promise<Replacement> {
  try {
    const countAt = async (tag: bigint | "latest") =>
      fromQuantity(await rpc.request<string>("eth_getTransactionCount", [sent.from, tag === "latest" ? tag : toQuantity(tag)]));
    if ((await countAt("latest")) <= sent.nonce) return { kind: "unmined" };
    const latest = fromQuantity(await rpc.request<string>("eth_blockNumber", []));
    let lo = sent.fromBlock;
    let hi = latest;
    if (hi < lo || hi - lo > MAX_REPLACEMENT_WINDOW) return { kind: "unknown" };
    // Already used before the search starts: the window is wrong, so say nothing.
    if (lo > 0n && (await countAt(lo - 1n)) > sent.nonce) return { kind: "unknown" };
    // Smallest block whose post-state count is past the nonce: the block that mined it.
    while (lo < hi) {
      const mid = (lo + hi) / 2n;
      if ((await countAt(mid)) > sent.nonce) hi = mid;
      else lo = mid + 1n;
    }
    const block = await rpc.request<{ transactions?: unknown[] } | null>("eth_getBlockByNumber", [toQuantity(lo), true]);
    const from = normalizeAddress(sent.from);
    const mined = (block?.transactions ?? [])
      .flatMap((t) => {
        const r = MinedTx.safeParse(t);
        return r.success ? [r.data] : [];
      })
      .find((t) => normalizeAddress(t.from) === from && fromQuantity(t.nonce) === sent.nonce);
    if (!mined) return { kind: "unknown" };
    const same =
      typeof mined.to === "string" &&
      normalizeAddress(mined.to) === normalizeAddress(sent.to) &&
      fromQuantity(mined.value) === sent.value &&
      (mined.input ?? "0x").toLowerCase() === sent.data.toLowerCase();
    return { kind: same ? "same" : "other", hash: mined.hash.toLowerCase() };
  } catch {
    return { kind: "unknown" };
  }
}

const MinedTx = z.object({
  hash: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
  from: z.string(),
  to: z.string().nullish(),
  value: z.string(),
  input: z.string().optional(),
  nonce: z.string(),
});
