// @pipeline scheduler
/**
 * Scheduled payments, Node side. Rust owns timing, limits, persistence and the queue
 * (frontend/src-tauri/src/scheduler.rs) and signing (the wallet core, signing/schedule_check.rs).
 * Lane B: a payment redeems the schedule's grant (an ERC-7710 delegation from the agent account,
 * signing/grant.rs) at MetaMask's pinned DelegationManager, sent by the wallet's session key. This
 * file does only what needs viem and the network, on verified reads:
 *
 *   readFramework       the pinned contracts' code hashes, the DelegationManager's pause state and
 *                       (for a new grant) the agent's nonce, at one block; Rust judges the report
 *   prepareRedemption   the session key's transaction carrying Rust's exact redemption calldata,
 *                       simulated on proven state, its gas proved there, checked against the fee cap
 *   broadcastRedemption the bytes Rust saved (re-verified: hash, fields, sender), after the last
 *                       checks, once; an unclear result is looked up by hash, never signed again
 *   reconcileTransfer   by hash, then by the account's nonce at confirmation depth
 *
 * Every error is sorted for Rust: "retry" (nothing was signed or sent; try again within the grace
 * window) or "block" (stop the schedule until the owner acts). Never "fall back".
 */
import {
  decodeFunctionResult,
  encodeFunctionData,
  formatUnits,
  getAddress,
  isAddress,
  keccak256,
  parseAbi,
  parseTransaction,
  recoverTransactionAddress,
  serializeTransaction,
  type Address,
  type Hex,
  type TransactionSerializableEIP1559,
} from "viem";
import { z } from "zod";
import type { ChainConfig } from "../chain/config";
import { fromQuantity, toQuantity } from "../chain/encoding";
import { assertRpcChain } from "../chain/endpoint";
import type { RpcClient } from "../chain/rpc";
import { intrinsicGas } from "../tx/batch";
import { lookupTransaction, sendOnce, type BroadcastOptions, type BroadcastOutcome } from "../tx/broadcast";
import { readFees, TransferError } from "../tx/send";
import { LeaseBusyError } from "./lease";
import { SEPOLIA_CAIP2, SigningModeError } from "./signing";

export class FeeCapError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FeeCapError";
  }
}

export type Disposition = "retry" | "block";

/** retry: nothing was signed or sent, a later attempt may work. block: the owner must act. */
export function dispositionOf(e: unknown): { disposition: Disposition; code: string; message: string } {
  const message = (e instanceof Error ? e.message : String(e)).split("\n")[0]!.slice(0, 300);
  if (e instanceof FeeCapError) return { disposition: "retry", code: "FEE_CAP", message };
  if (e instanceof LeaseBusyError) return { disposition: "retry", code: "LEASE_BUSY", message };
  if (e instanceof SigningModeError) return { disposition: "block", code: "AUTHORIZATION", message };
  if (e instanceof TransferError) {
    const block = ["INVALID_INPUT", "UNSUPPORTED_NETWORK", "UNSUPPORTED_RECIPIENT", "TAMPERED", "SIGNING_FAILED", "VERIFICATION_FAILED"];
    return { disposition: block.includes(e.code) ? "block" : "retry", code: e.code, message };
  }
  return { disposition: "retry", code: "ERROR", message };
}

// ---- Lane B: the delegation framework (MetaMask v1.3.0; pins and code hashes live in Rust, signing/grant.rs) ----

export const DELEGATION_MANAGER = getAddress("0xdb9B1e94B5b69Df7e401DDbedE43491141047dB3");
export const NONCE_ENFORCER = getAddress("0xDE4f2FAC4B3D87A1d9953Ca5FC09FCa7F366254f");
const frameworkAbi = parseAbi([
  "function paused() view returns (bool)",
  "function currentNonce(address delegationManager, address delegator) view returns (uint256)",
  "function redeemDelegations(bytes[] permissionContexts, bytes32[] modes, bytes[] executionCallDatas)",
]);
const REDEEM_SELECTOR = encodeFunctionData({ abi: frameworkAbi, functionName: "redeemDelegations", args: [[], [], []] }).slice(0, 10);
const GAS_BUFFER_PERCENT = 20n;
const GAS_ATTEMPTS = 4;

const address = z.string().refine((a) => isAddress(a), "not an address").transform((a) => getAddress(a));
const contracts = z.array(address).min(1).max(16).refine((c) => c.includes(DELEGATION_MANAGER), "the DelegationManager must be listed");
const wei = z.string().regex(/^(0|[1-9][0-9]{0,38})$/).transform(BigInt);
/** What Rust hands over: internal.grant.state. */
export const frameworkRequestSchema = z.object({ account: address.optional(), contracts }).strict();
/** What Rust hands over: internal.schedule.prepareRedemption (taskId is the bridge's). */
export const redemptionRequestSchema = z
  .object({ taskId: z.string(), from: address, data: z.string().regex(/^0x[0-9a-fA-F]+$/).transform((d): Hex => `0x${d.slice(2).toLowerCase()}`), feeCapWei: wei, contracts })
  .strict()
  .refine((r) => r.data.startsWith(REDEEM_SELECTOR), "'data' must be a redeemDelegations call");

/** keccak256 of each contract's runtime code, the pause state and (with an account) its grant nonce, at one block. */
export interface FrameworkReport {
  block: bigint;
  codeHashes: Record<string, Hex>;
  /** null when the DelegationManager couldn't answer (no code there): Rust refuses on the code hash. */
  paused: boolean | null;
  nonce?: bigint;
}

/** A malformed request from Rust is a bug, not a passing condition: it blocks the schedule. */
function parseRequest<T>(schema: z.ZodType<T>, request: unknown): T {
  const r = schema.safeParse(request);
  if (!r.success) throw new TransferError("INVALID_INPUT", `Bad request from the wallet core: ${r.error.issues[0]?.message ?? "invalid"}.`);
  return r.data;
}

async function headTag(rpc: RpcClient, chain: ChainConfig): Promise<{ block: bigint; tag: string }> {
  await assertRpcChain(rpc, chain);
  const head = await rpc.request<{ number?: string } | null>("eth_getBlockByNumber", ["latest", false]);
  if (!head?.number) throw new TransferError("RPC_ERROR", "The RPC returned no latest block.");
  const block = fromQuantity(head.number);
  return { block, tag: toQuantity(block) };
}

async function frameworkAt(rpc: RpcClient, tag: string, block: bigint, list: readonly Address[], account?: Address): Promise<FrameworkReport> {
  const hashes = await Promise.all(list.map(async (a) => [a, keccak256(await rpc.request<Hex>("eth_getCode", [a, tag]))] as const));
  const call = (to: Address, data: Hex) => rpc.request<Hex>("eth_call", [{ to, data }, tag]);
  const paused = await call(DELEGATION_MANAGER, encodeFunctionData({ abi: frameworkAbi, functionName: "paused" }))
    .then((data) => decodeFunctionResult({ abi: frameworkAbi, functionName: "paused", data }))
    .catch(() => null);
  const nonce = account
    ? decodeFunctionResult({
        abi: frameworkAbi,
        functionName: "currentNonce",
        data: await call(NONCE_ENFORCER, encodeFunctionData({ abi: frameworkAbi, functionName: "currentNonce", args: [DELEGATION_MANAGER, account] })),
      })
    : undefined;
  return { block, codeHashes: Object.fromEntries(hashes), paused, ...(nonce !== undefined ? { nonce } : {}) };
}

/** internal.grant.state: before Rust signs grants. `request` is checked here. */
export async function readFramework(deps: { rpc: RpcClient; chain: ChainConfig }, request: unknown): Promise<FrameworkReport> {
  const req = parseRequest(frameworkRequestSchema, request);
  const { block, tag } = await headTag(deps.rpc, deps.chain);
  return frameworkAt(deps.rpc, tag, block, req.contracts, req.account);
}

/** Gas left for execution under `gasLimit` (a plain call: the intrinsic cost and EIP-7623's floor), or 0. */
function executionGas(gasLimit: bigint, data: Hex): bigint {
  const { upfront, floor } = intrinsicGas(data, 0);
  return gasLimit < floor || gasLimit <= upfront ? 0n : gasLimit - upfront;
}

function errorOf(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).split("\n")[0]!.slice(0, 200);
}

export interface PreparedRedemption {
  report: FrameworkReport;
  /** Absent while the DelegationManager is paused: nothing was prepared. */
  tx?: TransactionSerializableEIP1559;
  unsigned?: Hex;
  approvalId?: Hex;
}

/**
 * internal.schedule.prepareRedemption: the session key's call to the pinned DelegationManager with
 * exactly Rust's calldata, no ETH. The framework report comes from the same block as the simulation.
 * The redemption must succeed on proven state, and again with exactly the gas the transaction gives
 * it (the node's estimate is only a starting point). The worst-case fee must fit the fee cap and the
 * session key's balance. Nothing is signed here; Rust checks the bytes against the grant and signs.
 */
export async function prepareRedemption(deps: { rpc: RpcClient; chain: ChainConfig }, request: unknown): Promise<PreparedRedemption> {
  const { rpc, chain } = deps;
  if (chain.chainId !== SEPOLIA_CAIP2) throw new TransferError("UNSUPPORTED_NETWORK", "Scheduled payments are Sepolia-only.");
  const req = parseRequest(redemptionRequestSchema, request);
  const { from, data } = req;
  if (req.feeCapWei <= 0n) throw new TransferError("INVALID_INPUT", "The schedule has no fee cap.");
  const { block, tag } = await headTag(rpc, chain);
  const report = await frameworkAt(rpc, tag, block, req.contracts);
  if (report.paused !== false) return { report };

  const simulate = (gas?: bigint) =>
    rpc.request<Hex>("eth_call", [{ from, to: DELEGATION_MANAGER, data, ...(gas !== undefined ? { gas: toQuantity(gas) } : {}) }, tag]);
  try {
    await simulate();
  } catch (e) {
    throw new TransferError("SIMULATION_FAILED", `The grant can't be redeemed at block ${block} (${errorOf(e)}). Nothing was signed.`);
  }
  const [balanceHex, nonceHex, fees, estimateHex] = await Promise.all([
    rpc.request<string>("eth_getBalance", [from, tag]),
    rpc.request<string>("eth_getTransactionCount", [from, "pending"]),
    readFees(rpc, tag),
    rpc.request<string>("eth_estimateGas", [{ from, to: DELEGATION_MANAGER, data, value: "0x0" }, "latest"]),
  ]);
  let gas = (fromQuantity(estimateHex) * (100n + GAS_BUFFER_PERCENT)) / 100n;
  for (let attempt = 1; ; attempt++) {
    const execution = executionGas(gas, data);
    if (execution > 0n && (await simulate(execution).then(() => true, () => false))) break;
    if (attempt === GAS_ATTEMPTS) throw new TransferError("SIMULATION_FAILED", `The redemption doesn't fit in ${gas} gas. Nothing was signed.`);
    gas *= 2n;
  }
  const maxFee = gas * fees.maxFeePerGas;
  if (maxFee > req.feeCapWei) {
    throw new FeeCapError(`The worst-case fee now (${formatUnits(maxFee, 18)} ETH) is above this schedule's fee cap (${formatUnits(req.feeCapWei, 18)} ETH). Nothing was signed.`);
  }
  if (fromQuantity(balanceHex) < maxFee) {
    throw new TransferError("INSUFFICIENT_ETH", `The wallet's session key ${from} needs up to ${formatUnits(maxFee, 18)} ETH for this payment's gas. Top it up, then the payment can go. Nothing was signed.`);
  }
  const tx: TransactionSerializableEIP1559 = {
    type: "eip1559",
    chainId: chain.numericId,
    nonce: Number(fromQuantity(nonceHex)),
    gas,
    maxFeePerGas: fees.maxFeePerGas,
    maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
    to: DELEGATION_MANAGER,
    value: 0n,
    data,
  };
  const unsigned = serializeTransaction(tx);
  return { report, tx, unsigned, approvalId: keccak256(unsigned) };
}

export interface SavedRedemption {
  tx: TransactionSerializableEIP1559 & { to: Address; data: Hex; gas: bigint; nonce: number };
  raw: Hex;
  hash: Hex;
  from: Address;
}

/**
 * Re-verifies bytes Rust saved before broadcast: EIP-1559 on this chain, a redemption at the pinned
 * DelegationManager with no ETH and no access list, the expected hash, and the expected sender.
 */
export async function savedRedemption(raw: Hex, chain: ChainConfig, from: Address, expectedHash: Hex): Promise<SavedRedemption> {
  const bad = (what: string) => new TransferError("VERIFICATION_FAILED", `Saved payment bytes failed verification (${what}). Nothing was broadcast.`);
  if (typeof raw !== "string" || !/^0x02[0-9a-fA-F]+$/.test(raw)) throw bad("not an EIP-1559 transaction");
  const hash = keccak256(raw);
  if (hash.toLowerCase() !== expectedHash.toLowerCase()) throw bad("hash");
  let parsed: ReturnType<typeof parseTransaction>;
  try {
    parsed = parseTransaction(raw);
  } catch {
    throw bad("unparseable");
  }
  if (parsed.type !== "eip1559" || parsed.chainId !== chain.numericId) throw bad("type or chain");
  if (!parsed.to || getAddress(parsed.to) !== DELEGATION_MANAGER || (parsed.value ?? 0n) !== 0n) throw bad("not a call to the DelegationManager");
  if (!parsed.data?.toLowerCase().startsWith(REDEEM_SELECTOR) || (parsed.accessList?.length ?? 0) > 0) throw bad("not a redemption");
  if (parsed.gas === undefined || parsed.maxFeePerGas === undefined || parsed.maxPriorityFeePerGas === undefined) throw bad("incomplete");
  const sender = await recoverTransactionAddress({ serializedTransaction: raw as Parameters<typeof recoverTransactionAddress>[0]["serializedTransaction"] });
  if (getAddress(sender) !== getAddress(from)) throw bad(`sent by ${sender}, not ${from}`);
  const tx = {
    type: "eip1559" as const,
    chainId: parsed.chainId,
    nonce: parsed.nonce ?? 0,
    gas: parsed.gas,
    maxFeePerGas: parsed.maxFeePerGas,
    maxPriorityFeePerGas: parsed.maxPriorityFeePerGas,
    to: DELEGATION_MANAGER,
    value: 0n,
    data: parsed.data,
  };
  return { tx, raw, hash, from: getAddress(from) };
}

export type SavedBroadcastOutcome = BroadcastOutcome | { status: "not-sent"; hash: Hex; detail: string };

/**
 * internal.tx.broadcast: the last checks, then one eth_sendRawTransaction of the saved bytes. The
 * session key's next nonce must still be this payment's (if not, it may already be on the network:
 * looked up by hash), and the redemption must still succeed with its own gas on the latest state.
 * "not-sent" means these checks stopped it (nothing was sent by THIS call).
 */
export async function broadcastRedemption(
  rpc: RpcClient,
  chain: ChainConfig,
  saved: { raw: Hex; hash: Hex; from: Address },
  options: BroadcastOptions = {},
): Promise<SavedBroadcastOutcome> {
  const s = await savedRedemption(saved.raw, chain, saved.from, saved.hash);
  await assertRpcChain(rpc, chain);
  const pending = fromQuantity(await rpc.request<string>("eth_getTransactionCount", [s.from, "pending"]));
  if (pending !== BigInt(s.tx.nonce)) {
    if ((await lookupTransaction(rpc, s.hash)) === "found") {
      return { status: "already-known", hash: s.hash, detail: "This exact signed payment is already known to the network; it was not sent again." };
    }
    return { status: "not-sent", hash: s.hash, detail: `The session key's next nonce changed (now ${pending}, signed ${s.tx.nonce}). Nothing was broadcast.` };
  }
  try {
    await rpc.request<Hex>("eth_call", [{ from: s.from, to: DELEGATION_MANAGER, data: s.tx.data, gas: toQuantity(executionGas(s.tx.gas, s.tx.data)) }, "latest"]);
  } catch (e) {
    return { status: "not-sent", hash: s.hash, detail: `The grant can't be redeemed now (${errorOf(e)}). Nothing was broadcast.` };
  }
  return sendOnce(rpc, s.raw, s.hash, options);
}

export type ReconcileState = "confirmed" | "pending" | "conflict" | "not-found";

export interface ReconcileResult {
  state: ReconcileState;
  detail: string;
  confirmations?: number;
  blockNumber?: string;
  blockHash?: Hex;
  receiptStatus?: 0 | 1;
  /** not-found only: another pending transaction uses this nonce (NOT proof of replacement). */
  pendingConflict?: boolean;
}

type Receipt = { blockNumber?: string; blockHash?: Hex; status?: string } | null;

/**
 * Where a sent (or possibly sent) transaction stands. Read-only.
 *   confirmed   receipt at >= chain.confirmations, and that block is still canonical
 *   pending     in the mempool, included but not deep enough, or the nonce was taken in a block
 *               that is not deep enough yet (wait; a reorg could still change it)
 *   conflict    a DIFFERENT transaction from this account is confirmed at this nonce
 *   not-found   not visible; safe to re-send the same bytes unless pendingConflict
 */
export async function reconcileTransfer(rpc: RpcClient, chain: ChainConfig, sent: { hash: Hex; from: Address; nonce: bigint }): Promise<ReconcileResult> {
  const [receipt, headHex] = await Promise.all([rpc.request<Receipt>("eth_getTransactionReceipt", [sent.hash]), rpc.request<string>("eth_blockNumber")]);
  const head = fromQuantity(headHex);
  if (receipt?.blockNumber && receipt.blockHash) {
    const blockNumber = fromQuantity(receipt.blockNumber);
    const confirmations = Number(head - blockNumber + 1n);
    if (confirmations < chain.confirmations) {
      return { state: "pending", confirmations, detail: `Included; ${confirmations} of ${chain.confirmations} confirmations.` };
    }
    const block = await rpc.request<{ hash?: string } | null>("eth_getBlockByNumber", [toQuantity(blockNumber), false]);
    if (!block?.hash || block.hash.toLowerCase() !== receipt.blockHash.toLowerCase()) {
      return { state: "pending", detail: "The including block is no longer canonical (reorganization); re-checking." };
    }
    return {
      state: "confirmed",
      confirmations,
      blockNumber: blockNumber.toString(),
      blockHash: receipt.blockHash,
      receiptStatus: receipt.status === "0x1" ? 1 : 0,
      detail: receipt.status === "0x1" ? "Confirmed." : "Confirmed but reverted.",
    };
  }
  if (await rpc.request<unknown>("eth_getTransactionByHash", [sent.hash])) return { state: "pending", detail: "In the mempool, not yet in a block." };

  const depth = head - BigInt(chain.confirmations) + 1n;
  const count = (tag: string) => rpc.request<string>("eth_getTransactionCount", [sent.from, tag]).then(fromQuantity);
  const [atDepth, latest, pending] = await Promise.all([count(toQuantity(depth > 0n ? depth : 0n)), count("latest"), count("pending")]);
  if (atDepth > sent.nonce) {
    return { state: "conflict", detail: `A different transaction from this account was confirmed with nonce ${sent.nonce}; this payment can never be included.` };
  }
  if (latest > sent.nonce) {
    return { state: "pending", detail: `Nonce ${sent.nonce} was used by another transaction in a recent block; waiting for confirmations before deciding.` };
  }
  const pendingConflict = pending > sent.nonce;
  return {
    state: "not-found",
    pendingConflict,
    detail: pendingConflict
      ? "Not visible, and another pending transaction uses this nonce. That is not proof of replacement; still checking."
      : "Not visible on the network.",
  };
}
