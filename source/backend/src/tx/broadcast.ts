// @pipeline broadcast
/**
 * Broadcasts a signed, verified transfer exactly once.
 *
 *   1. last checks (read-only; any change stops the send, nothing is adjusted):
 *        chain id still the expected chain · pending nonce still the signed nonce · balance still
 *        covers value + gas × maxFeePerGas
 *   2. eth_sendRawTransaction(raw), once
 *   3. the returned hash must equal the locally computed keccak256(raw)
 *   4. errors are sorted: "already known" / clear rejection / unclear. An unclear result (timeout,
 *      network or HTTP error, unrecognised message) is looked up by the local hash; it is NEVER
 *      re-signed, because a new signature after an unclear broadcast can pay twice.
 *
 * Re-sending the SAME raw bytes is safe (same hash and nonce, included at most once); the CLI
 * offers that explicitly when the outcome stays unknown, by calling this function again.
 */
import type { Hex } from "viem";
import { getEthBalance } from "../chain/balances";
import type { ChainConfig } from "../chain/config";
import { fromQuantity } from "../chain/encoding";
import { assertRpcChain, WrongChainError } from "../chain/endpoint";
import { RpcError, type RpcClient } from "../chain/rpc";
import { TransferError } from "./send";
import type { SignedTransfer } from "./sign";

export type BroadcastStatus =
  | "accepted" // an RPC node has the transaction (pending); NOT the same as included
  | "already-known" // these exact bytes were already known; nothing new was sent
  | "rejected" // the node refused it; it was not broadcast
  | "unknown"; // unclear: may or may not have reached the network

export interface BroadcastOutcome {
  status: BroadcastStatus;
  /** Local hash: always the authoritative one. */
  hash: Hex;
  /** What the RPC returned, when it differs from `hash`. */
  rpcHash?: string;
  /** The node's error message, if any (may need redaction before printing). */
  error?: string;
  /** One-line explanation for the user. */
  detail: string;
}

export interface BroadcastOptions {
  /** Hash lookups after an unclear result. */
  lookupAttempts?: number;
  lookupDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

/** How an eth_sendRawTransaction error is handled. Provider wording varies: unknown = "ambiguous". */
export function classifySendError(e: unknown): "already-known" | "nonce-used" | "rejected" | "ambiguous" {
  // Only an answer from the node itself (JSON-RPC error codes are negative) can be a clear rejection.
  // Timeouts, network failures and HTTP errors (code = HTTP status, or none) are unclear.
  if (!(e instanceof RpcError) || e.code === undefined || e.code >= 0) return "ambiguous";
  const msg = e.message.toLowerCase();
  if (/already known|known transaction|already imported|already exists|alreadyknown/.test(msg)) return "already-known";
  if (/nonce too low|nonce has already been used|oldnonce|nonce is too low/.test(msg)) return "nonce-used";
  if (
    /insufficient funds|intrinsic gas too low|exceeds block gas limit|invalid sender|invalid signature|chain ?id|underpriced|fee cap|tip higher than|priority fee .* higher|nonce too high|rlp|could not decode|invalid transaction/.test(
      msg,
    )
  ) {
    return "rejected";
  }
  return "ambiguous";
}

/** Is the transaction known to the RPC (in a mempool or mined)? "error" if the lookups failed. */
export async function lookupTransaction(rpc: RpcClient, hash: Hex): Promise<"found" | "not-found" | "error"> {
  try {
    const [tx, receipt] = await Promise.all([
      rpc.request<unknown>("eth_getTransactionByHash", [hash]),
      rpc.request<unknown>("eth_getTransactionReceipt", [hash]),
    ]);
    return tx || receipt ? "found" : "not-found";
  } catch {
    return "error";
  }
}

async function lookupRepeatedly(rpc: RpcClient, hash: Hex, opts: Required<BroadcastOptions>): Promise<"found" | "not-found" | "error"> {
  let last: "found" | "not-found" | "error" = "error";
  for (let i = 0; i < opts.lookupAttempts; i++) {
    if (i > 0) await opts.sleep(opts.lookupDelayMs);
    last = await lookupTransaction(rpc, hash);
    if (last === "found") return last;
  }
  return last;
}

/**
 * Read-only checks right before broadcast. Throws PRECHECK_FAILED (nothing sent) if anything the
 * approval depended on has changed. Returns alreadyKnown when this exact transaction is already on
 * the network (e.g. a re-broadcast after an unclear result).
 */
export async function checkBeforeBroadcast(rpc: RpcClient, chain: ChainConfig, signed: SignedTransfer): Promise<{ alreadyKnown: boolean }> {
  try {
    await assertRpcChain(rpc, chain);
  } catch (e) {
    if (e instanceof WrongChainError) throw new TransferError("PRECHECK_FAILED", `${e.message} Nothing was broadcast.`);
    throw e;
  }
  if (signed.tx.chainId !== chain.numericId) throw new TransferError("PRECHECK_FAILED", "The signed chain id is not the selected network. Nothing was broadcast.");

  const pending = fromQuantity(await rpc.request<string>("eth_getTransactionCount", [signed.from, "pending"]));
  if (pending !== BigInt(signed.tx.nonce)) {
    if ((await lookupTransaction(rpc, signed.hash)) === "found") return { alreadyKnown: true };
    throw new TransferError(
      "PRECHECK_FAILED",
      `The account's next nonce changed (now ${pending}, approved ${signed.tx.nonce}): another transaction from this account was sent or is pending. ` +
        "Nothing was broadcast; run the command again for a fresh preview.",
    );
  }

  const balance = await getEthBalance(rpc, signed.from);
  const maxTotal = signed.tx.value + signed.tx.gas * signed.tx.maxFeePerGas;
  if (balance < maxTotal) {
    throw new TransferError("PRECHECK_FAILED", "The balance no longer covers the amount plus the maximum fee. Nothing was broadcast.");
  }
  return { alreadyKnown: false };
}

/** Last checks, then one eth_sendRawTransaction. Never signs; never changes nonce, gas or fees. */
export async function broadcastSignedTransfer(
  rpc: RpcClient,
  chain: ChainConfig,
  signed: SignedTransfer,
  options: BroadcastOptions = {},
): Promise<BroadcastOutcome> {
  const opts: Required<BroadcastOptions> = { lookupAttempts: 3, lookupDelayMs: 3_000, sleep: defaultSleep, ...options };
  const hash = signed.hash;

  let pre: { alreadyKnown: boolean };
  try {
    pre = await checkBeforeBroadcast(rpc, chain, signed);
  } catch (e) {
    if (e instanceof TransferError) throw e;
    throw new TransferError("PRECHECK_FAILED", `Could not run the final checks (${e instanceof Error ? e.message : String(e)}). Nothing was broadcast.`);
  }
  if (pre.alreadyKnown) {
    return { status: "already-known", hash, detail: "This exact signed transaction is already known to the network; it was not sent again." };
  }

  return sendOnce(rpc, signed.raw, hash, opts);
}

/**
 * One eth_sendRawTransaction of exactly `raw`, after the caller's own last checks. An unclear result is
 * looked up by hash, never sent or signed again. Shared by sends, swaps and batches.
 */
export async function sendOnce(rpc: RpcClient, raw: Hex, hash: Hex, options: BroadcastOptions = {}): Promise<BroadcastOutcome> {
  const opts: Required<BroadcastOptions> = { lookupAttempts: 3, lookupDelayMs: 3_000, sleep: defaultSleep, ...options };
  let returned: unknown;
  try {
    returned = await rpc.request<string>("eth_sendRawTransaction", [raw]);
  } catch (e) {
    const kind = classifySendError(e);
    const error = e instanceof Error ? e.message.split("\n")[0]!.slice(0, 300) : String(e);
    if (kind === "already-known") {
      return { status: "already-known", hash, error, detail: "The node already has this exact transaction (pending); it was not sent twice." };
    }
    if (kind === "rejected") {
      return { status: "rejected", hash, error, detail: "The node refused the transaction, so it was not broadcast. Fix the cause and run the command again." };
    }
    // nonce-used or unclear: find out by hash, never by signing again
    const found = await lookupRepeatedly(rpc, hash, opts);
    if (found === "found") {
      return { status: "accepted", hash, error, detail: "The RPC call reported an error, but the network has this transaction." };
    }
    if (kind === "nonce-used") {
      return { status: "rejected", hash, error, detail: "The nonce was already used by a different transaction, so this one can never be included." };
    }
    return {
      status: "unknown",
      hash,
      error,
      detail: "The broadcast result is unclear and the network does not show this transaction yet. It may still arrive. Check its status before sending anything again.",
    };
  }

  if (typeof returned !== "string" || returned.toLowerCase() !== hash.toLowerCase()) {
    return {
      status: "unknown",
      hash,
      rpcHash: String(returned).slice(0, 80),
      detail: "The RPC returned a different transaction hash than the one computed locally. The local hash is authoritative; check its status before doing anything else.",
    };
  }
  return { status: "accepted", hash, detail: "Accepted by the RPC node: pending in the mempool, not yet in a block." };
}
