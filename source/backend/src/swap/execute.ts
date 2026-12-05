/**
 * Prepare -> approve -> swap, with the deterministic checks from swap_test's harness:
 *   - tokens must be on the verified list; slippage at most 1%
 *   - per-transaction spending cap ($10,000 at the list's reference prices)
 *   - the swap may only target an allowlisted DEX router (or WETH9 for wrap/unwrap)
 *   - approvals are for the exact swap amount, to the selected router, never uint256.max
 *   - the exact swap transaction is simulated (eth_call) before it can be signed
 *   - a prepared swap expires with its on-chain deadline
 *
 * Signing is the wallet core's (Rust): `unsignedStep` fills one step's exact transaction, Rust checks
 * and signs it, and `attachSignedStep` accepts it only if it is exactly that transaction from the
 * prepared sender. The hash is computed locally so it is saved before broadcast.
 */
import { randomUUID } from "node:crypto";
import { transferFieldMismatches, type ApprovedTx } from "../tx/sign";
import {
  getAddress,
  keccak256,
  recoverTransactionAddress,
  serializeTransaction,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { allowedRouters, buildApproveCalldata, buildSwapCall, getQuote, UINT256_MAX, type Quote, type UnsignedCall } from "./aggregator";
import { isUnverified, UNVERIFIED_MESSAGE } from "../verify/unverified";

export const MAX_TX_USD = 10_000;
export const SWAP_DEADLINE_SECONDS = 1200;

export type Step = "approve" | "swap";

export interface PreparedSwap {
  id: string;
  from: Address;
  quote: Quote;
  valueUsd: number;
  approve: UnsignedCall | null;
  swap: UnsignedCall;
  simulated: boolean;
  simulationError: string | null;
  expiresAt: number;
}

/** What the UI sees: everything except the raw call objects is plain JSON. */
export function publicView(p: PreparedSwap) {
  return {
    id: p.id,
    from: p.from,
    quote: p.quote,
    valueUsd: p.valueUsd,
    needsApproval: !!p.approve,
    approve: p.approve && { to: p.approve.to, data: p.approve.data, amountRaw: p.quote.amountInRaw, spender: p.swap.to },
    swap: { to: p.swap.to, data: p.swap.data, value: p.swap.value.toString() },
    simulated: p.simulated,
    simulationError: p.simulationError,
    expiresAt: p.expiresAt,
  };
}

const pending = new Map<string, PreparedSwap>();

/** The account a prepared swap spends from (the bridge keys its Tor circuit by it), if it is still held. */
export function swapSender(id: string): Address | undefined {
  return pending.get(id)?.from;
}

/** Re-simulates a prepared swap's existing calldata on `id` after its token approval confirms on chain. */
export async function simulatePreparedSwap(client: PublicClient, id: string): Promise<ReturnType<typeof publicView>> {
  const p = pending.get(id);
  if (!p) throw new Error("Unknown or already-completed swap. Get a new quote.");
  if (p.expiresAt < Date.now()) {
    pending.delete(id);
    throw new Error("This quote expired. Get a new quote.");
  }
  try {
    await client.call({ account: p.from, to: p.swap.to, data: p.swap.data, value: p.swap.value });
  } catch (e) {
    throw new Error(`Swap simulation reverted: ${shortError(e)}`);
  }
  p.approve = null;
  p.simulated = true;
  p.simulationError = null;
  return publicView(p);
}

export async function prepareSwap(
  client: PublicClient,
  p: { tokenIn: string; tokenOut: string; amountIn: string; slippageBps: number; from: string; venues?: readonly string[] },
  opts?: { ratesUsd?: Partial<Record<string, number>> },
): Promise<PreparedSwap> {
  const from = getAddress(p.from);
  const quote = await getQuote(client, { ...p, user: from }, opts);

  const valueUsd = Number(quote.amountIn) * quote.tokenIn.rate_usd;
  if (valueUsd > MAX_TX_USD) {
    throw new Error(`Spending cap: swap value $${valueUsd.toLocaleString("en-US")} exceeds the per-transaction cap of $${MAX_TX_USD.toLocaleString("en-US")}.`);
  }

  const swap = buildSwapCall(quote, from, SWAP_DEADLINE_SECONDS);
  if (!allowedRouters().has(swap.to.toLowerCase())) throw new Error(`Swap target ${swap.to} is not an allowlisted DEX router.`);

  const a = quote.allowance!;
  const amountRaw = BigInt(quote.amountInRaw);
  let approve: UnsignedCall | null = null;
  if (a.needsApproval) {
    if (amountRaw <= 0n || amountRaw >= UINT256_MAX) throw new Error("Unlimited approval (uint256.max) is forbidden.");
    if (a.spender?.toLowerCase() !== swap.to.toLowerCase()) throw new Error("Approval spender does not match the selected router.");
    approve = { to: quote.tokenIn.address, data: buildApproveCalldata(swap.to, amountRaw), value: 0n };
  }

  let simulated = false;
  let simulationError: string | null = null;
  if (!a.hasSufficientBalance) simulationError = `Insufficient balance: you have ${a.balance} ${quote.tokenIn.symbol}.`;
  else if (approve) simulationError = "Approve first (step 1); the swap is then re-quoted and simulated.";
  else {
    try {
      await client.call({ account: from, to: swap.to, data: swap.data, value: swap.value });
      simulated = true;
    } catch (e) {
      throw new Error(`Swap simulation reverted: ${shortError(e)}`);
    }
  }

  const prepared: PreparedSwap = {
    id: randomUUID(),
    from,
    quote,
    valueUsd,
    approve,
    swap,
    simulated,
    simulationError,
    expiresAt: Date.now() + SWAP_DEADLINE_SECONDS * 1000,
  };
  for (const [k, v] of pending) if (v.expiresAt < Date.now()) pending.delete(k);
  pending.set(prepared.id, prepared);
  return prepared;
}

/** A signed step, not yet broadcast. Save `hash` to tracked_transactions before broadcasting. */
export interface SignedStep {
  step: Step;
  hash: Hex;
  chainId: string; // "eip155:<id>"
  nonce: string; // decimal
  from: Address;
}

export interface BroadcastResult {
  step: Step;
  hash: Hex;
  /** "unknown": the RPC call failed, so it may or may not have reached the network */
  status: "success" | "reverted" | "pending" | "unknown";
  blockNumber: string | null;
  blockHash: Hex | null;
  error?: string;
}

const signed = new Map<string, { raw: Hex } & SignedStep>(); // key: `${id}:${step}`

/** The prepared swap and the call for `step`, if that step may be signed now. */
function stepCall(id: string, step: Step): { p: PreparedSwap; call: UnsignedCall } {
  const p = pending.get(id);
  if (!p) throw new Error("Unknown or already-completed swap. Get a new quote.");
  if (p.expiresAt < Date.now()) {
    pending.delete(id);
    throw new Error("This quote expired. Get a new quote.");
  }
  if (signed.has(`${id}:${step}`)) throw new Error("This step is already signed: broadcast it, or get a new quote.");
  if (step === "approve") {
    if (!p.approve) throw new Error("No approval is needed for this swap.");
    if (!p.quote.allowance?.hasSufficientBalance) throw new Error("Insufficient balance for this swap.");
    return { p, call: p.approve };
  }
  if (!p.simulated) throw new Error(p.simulationError ?? "The swap has not passed simulation.");
  return { p, call: p.swap };
}

/** How long the wallet core may take to sign a filled step (as a prepared send: 2 minutes). */
export const SIGN_WINDOW_MS = 2 * 60 * 1000;
const filled = new Map<string, { tx: FilledTx; approvalId: Hex; expiresAt: number }>(); // key: `${id}:${step}`

/**
 * One step's exact unsigned transaction for the wallet core (Rust) to check and sign: nonce, gas and
 * fees filled from the chain once, here, valid for SIGN_WINDOW_MS. `approvalId` = keccak256(unsigned).
 * An approval comes with the swap it is for (`swap`, fixed when the swap was prepared): Rust signs the
 * approval only for exactly that swap's input token, router and amount (swap_check::check_approve_pair).
 */
export async function unsignedStep(
  client: PublicClient,
  id: string,
  step: Step,
): Promise<{ unsigned: Hex; approvalId: Hex; from: Address; expiresAt: number; swap?: { to: Address; data: Hex; value: string } }> {
  const { p, call } = stepCall(id, step);
  const tx = await fillTx(client, p.from, call);
  const unsigned = serializeTransaction(tx);
  const approvalId = keccak256(unsigned);
  const now = Date.now();
  const expiresAt = Math.min(now + SIGN_WINDOW_MS, p.expiresAt);
  for (const [k, v] of filled) if (v.expiresAt < now) filled.delete(k);
  filled.set(`${id}:${step}`, { tx, approvalId, expiresAt });
  const swap = step === "approve" ? { to: p.swap.to, data: p.swap.data, value: p.swap.value.toString() } : undefined;
  return { unsigned, approvalId, from: p.from, expiresAt, ...(swap ? { swap } : {}) };
}

/**
 * The wallet core's signature for a step filled by `unsignedStep`: accepted only if it is exactly
 * that transaction (every field, the approval id, a canonical signature) signed by the swap's sender.
 * Then held for `broadcastStep`.
 */
export async function attachSignedStep(id: string, step: Step, raw: Hex, hold: (from: string) => void): Promise<SignedStep> {
  const key = `${id}:${step}`;
  const f = filled.get(key);
  const p = pending.get(id);
  if (!f || !p || f.expiresAt < Date.now()) throw new Error("This step's transaction expired or was never filled. Sign it again.");
  if (signed.has(key)) throw new Error("This step is already signed: broadcast it, or get a new quote.");
  const problems = transferFieldMismatches(raw, f.tx);
  if (problems.length) throw new Error(`The signed transaction does not match what was filled: ${problems.join("; ")}. Nothing was broadcast.`);
  const sender = await recoverTransactionAddress({ serializedTransaction: raw as Parameters<typeof recoverTransactionAddress>[0]["serializedTransaction"] });
  if (sender.toLowerCase() !== p.from.toLowerCase()) throw new Error(`The signed transaction is from ${sender}, not ${p.from}. Nothing was broadcast.`);
  const result: SignedStep = { step, hash: keccak256(raw), chainId: `eip155:${f.tx.chainId}`, nonce: String(f.tx.nonce), from: p.from };
  hold(p.from); // the account's nonce is this step's until it is broadcast, as for a send or a batch
  signed.set(key, { raw, ...result });
  filled.delete(key);
  return result;
}

/** Broadcasts a step the wallet core signed (`attachSignedStep`) and waits for its receipt. Never re-signs. */
export async function broadcastStep(client: PublicClient, id: string, step: Step, release: (from: string) => void): Promise<BroadcastResult> {
  const key = `${id}:${step}`;
  const s = signed.get(key);
  if (!s) throw new Error("Nothing signed for this step. Sign it first.");
  signed.delete(key); // one broadcast per signature; a retry needs a fresh sign (and a new tracked row)
  let fresh: boolean;
  try {
    fresh = await nonceStillNext(client, s);
  } catch (e) {
    release(s.from); // nothing was sent; the quote stays, so the step can be signed again
    throw e;
  }
  if (step === "swap") pending.delete(id);
  const base = { step, hash: s.hash, blockNumber: null, blockHash: null };
  if (fresh) {
    try {
      const hash = await client.sendRawTransaction({ serializedTransaction: s.raw });
      if (hash.toLowerCase() !== s.hash.toLowerCase()) throw new Error("RPC returned an unexpected transaction hash.");
    } catch (e) {
      // An unclear send may still have reached the network: look it up by hash, never re-sign.
      const known = await client.getTransaction({ hash: s.hash }).then(() => true, () => false);
      if (!known) return { ...base, status: "unknown", error: shortError(e) }; // unclear: the hold expires on its own
    }
  }
  release(s.from); // on the network: the account's pending nonce is past it
  // Poll for the receipt for up to RECEIPT_WAIT_MS. A failed lookup (a transient RPC or Tor error) is
  // not an answer: keep polling. Only the deadline turns into "pending".
  const until = Date.now() + RECEIPT_WAIT_MS;
  while (Date.now() < until) {
    await new Promise((done) => setTimeout(done, RECEIPT_POLL_MS));
    const r = await client.getTransactionReceipt({ hash: s.hash }).catch(() => null);
    if (r) return { ...base, status: r.status, blockNumber: r.blockNumber.toString(), blockHash: r.blockHash };
  }
  return { ...base, status: "pending" };
}

/**
 * Before a step is sent: true if its nonce is still the account's next one, false if these exact
 * bytes are already known to the network (follow them, don't send). Anything else means another
 * transaction took the nonce, and sending would replace or collide with it: refused.
 */
export async function nonceStillNext(
  client: Pick<PublicClient, "getTransactionCount" | "getTransaction">,
  s: { from: string; nonce: string; hash: Hex },
): Promise<boolean> {
  const next = await client.getTransactionCount({ address: getAddress(s.from), blockTag: "pending" });
  if (BigInt(next) === BigInt(s.nonce)) return true;
  if (await client.getTransaction({ hash: s.hash }).then(() => true, () => false)) return false;
  throw new Error(`The account's next nonce changed (now ${next}, approved ${s.nonce}): another transaction was sent. Nothing was broadcast; sign it again.`);
}

const RECEIPT_WAIT_MS = 180_000;
const RECEIPT_POLL_MS = 6_000;

/** Current on-chain state of a transaction, for reconciling tracked rows. */
export async function transactionState(client: PublicClient, hash: Hex): Promise<Omit<BroadcastResult, "step">> {
  const base = { hash, blockNumber: null, blockHash: null };
  try {
    const r = await client.getTransactionReceipt({ hash });
    return { hash, status: r.status, blockNumber: r.blockNumber.toString(), blockHash: r.blockHash };
  } catch {
    // no receipt yet
  }
  try {
    await client.getTransaction({ hash });
    return { ...base, status: "pending" };
  } catch {
    return { ...base, status: "unknown" };
  }
}

/** A swap step with nonce, gas and fees filled: every field the signer signs. */
type FilledTx = ApprovedTx;

/** Nonce, gas and fees from the chain; never from the caller. */
async function fillTx(client: PublicClient, from: Address, call: UnsignedCall): Promise<FilledTx> {
  const [chainId, nonce, fees, gasEstimate] = await Promise.all([
    client.chain?.id !== undefined ? Promise.resolve(client.chain.id) : client.getChainId(),
    client.getTransactionCount({ address: from, blockTag: "pending" }),
    client.estimateFeesPerGas(),
    client.estimateGas({ account: from, to: call.to, data: call.data, value: call.value }).catch((e) => {
      throw new Error(`Gas estimation failed (the transaction would revert): ${shortError(e)}`);
    }),
  ]);
  const gas = (gasEstimate * 12n) / 10n;
  return {
    type: "eip1559",
    chainId,
    nonce,
    to: call.to,
    data: call.data,
    value: call.value,
    gas,
    maxFeePerGas: fees.maxFeePerGas,
    maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
  };
}

export function shortError(e: unknown): string {
  // viem replaces an RPC error's message with a generic one ("Missing or invalid parameters." for
  // code -32000); a read the wallet couldn't verify must say so (src/verify).
  if (isUnverified(e)) return UNVERIFIED_MESSAGE;
  const err = e as { shortMessage?: string; message?: string };
  return (err.shortMessage ?? err.message ?? String(e)).split("\n")[0]!.slice(0, 300);
}
