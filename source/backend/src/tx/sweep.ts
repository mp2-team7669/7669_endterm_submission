// @pipeline sign
/**
 * Sweeping a one-time account (a gift account now, a stealth address later): Node reads the chain and
 * builds the unsigned transfer; Rust checks and signs it (frontend/src-tauri/src/signing/gift.rs) with
 * the account's key, which never reaches Node. The sweep is a plain transfer of the whole balance,
 * value = balance − gas × maxFeePerGas, so the gas comes out of the account itself. The gas is 21,000,
 * or NEW_ACCOUNT_TRANSFER_GAS when the destination has never held anything: on Sepolia such a transfer
 * uses 204,600 gas (measured 2026-12-04), and at 21,000 it runs out of gas and only burns the fee.
 */
import { getAddress, isAddress, keccak256, parseTransaction, recoverTransactionAddress, serializeTransaction, type Address, type Hex, type TransactionSerializedEIP1559 } from "viem";
import { getEthBalance } from "../chain/balances";
import { fromQuantity, toQuantity } from "../chain/encoding";
import type { RpcClient } from "../chain/rpc";
import { sendOnce, type BroadcastStatus } from "./broadcast";
import { readFees, STANDARD_TRANSFER_GAS } from "./send";

const SEPOLIA_CHAIN_ID = 11_155_111;

/** Gas for a plain transfer into an account with no balance, nonce or code (Rust: signing/gift.rs). */
export const NEW_ACCOUNT_TRANSFER_GAS = 210_000n;
const SWEEP_GAS = new Set([STANDARD_TRANSFER_GAS, NEW_ACCOUNT_TRANSFER_GAS]);

export type SweepErrorCode = "bad_address" | "too_small" | "not_a_sweep" | "rejected";

export class SweepError extends Error {
  constructor(
    readonly code: SweepErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "SweepError";
  }
}

export interface PreparedSweep {
  unsigned: Hex;
  /** The balance read in the same block as the fees, as a decimal string of wei. */
  balanceWei: string;
}

function address(value: string): Address {
  if (!isAddress(value, { strict: false })) throw new SweepError("bad_address", "Not an account address.");
  return getAddress(value);
}

/** The account's balance (wei, decimal string). */
export async function sweepBalance(rpc: RpcClient, account: string): Promise<string> {
  return (await getEthBalance(rpc, address(account))).toString();
}

/** Confirmed balance and outgoing tx count (`nonce > 0` means the one-time gift was swept). */
export async function sweepState(rpc: RpcClient, account: string): Promise<{ balanceWei: string; nonce: number }> {
  const from = address(account);
  const [balance, nonceHex] = await Promise.all([
    getEthBalance(rpc, from),
    rpc.request<string>("eth_getTransactionCount", [from, "latest"]),
  ]);
  return { balanceWei: balance.toString(), nonce: Number(fromQuantity(nonceHex)) };
}

/** The unsigned sweep of everything `from` holds to `to`, built from one block. */
export async function prepareSweep(rpc: RpcClient, fromAddress: string, toAddress: string): Promise<PreparedSweep> {
  const from = address(fromAddress);
  const to = address(toAddress);
  const block = await rpc.request<{ number?: string } | null>("eth_getBlockByNumber", ["latest", false]);
  if (!block?.number) throw new SweepError("rejected", "The RPC returned no latest block.");
  const number = fromQuantity(block.number);
  const tag = toQuantity(number);
  const [balance, nonceHex, fees, toBalance, toNonce, toCode] = await Promise.all([
    getEthBalance(rpc, from, number),
    // The confirmed nonce, not "pending": every sweep of a one-time account then spends the same nonce, so a retry
    // replaces a stuck sweep instead of queueing behind it, and at most one sweep can ever confirm (G-04, G-06).
    rpc.request<string>("eth_getTransactionCount", [from, "latest"]),
    readFees(rpc, tag),
    getEthBalance(rpc, to, number),
    rpc.request<string>("eth_getTransactionCount", [to, tag]),
    rpc.request<string>("eth_getCode", [to, tag]),
  ]);
  const fresh = toBalance === 0n && fromQuantity(toNonce) === 0n && (toCode === "0x" || toCode === "");
  const gas = fresh ? NEW_ACCOUNT_TRANSFER_GAS : STANDARD_TRANSFER_GAS;
  const fee = gas * fees.maxFeePerGas;
  if (balance <= fee) throw new SweepError("too_small", "This gift is too small to cover the network fee, or it was already claimed.");
  const unsigned = serializeTransaction({
    type: "eip1559",
    chainId: SEPOLIA_CHAIN_ID,
    nonce: Number(fromQuantity(nonceHex)),
    to,
    value: balance - fee,
    gas,
    maxFeePerGas: fees.maxFeePerGas,
    maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
  });
  return { unsigned, balanceWei: balance.toString() };
}

/**
 * Broadcasts a signed sweep once: it must be a plain Sepolia transfer with no data, signed by `from`.
 * An unclear result is looked up by hash, never sent or signed again (sendOnce).
 */
const isEip1559 = (raw: Hex): raw is TransactionSerializedEIP1559 => raw.startsWith("0x02");

export async function broadcastSweep(rpc: RpcClient, fromAddress: string, raw: Hex): Promise<{ hash: Hex; status: BroadcastStatus }> {
  const from = address(fromAddress);
  if (!isEip1559(raw)) throw new SweepError("not_a_sweep", "Only a plain transfer from the gift account is broadcast.");
  let tx;
  try {
    tx = parseTransaction(raw);
  } catch {
    throw new SweepError("not_a_sweep", "The signed claim is malformed.");
  }
  if (tx.type !== "eip1559" || tx.chainId !== SEPOLIA_CHAIN_ID || (tx.data !== undefined && tx.data !== "0x") || tx.gas === undefined || !SWEEP_GAS.has(tx.gas)) {
    throw new SweepError("not_a_sweep", "Only a plain transfer from the gift account is broadcast.");
  }
  const signer = await recoverTransactionAddress({ serializedTransaction: raw });
  if (getAddress(signer) !== from) throw new SweepError("not_a_sweep", "The claim isn't signed by the gift account.");
  const hash = keccak256(raw);
  const outcome = await sendOnce(rpc, raw, hash);
  if (outcome.status === "rejected") throw new SweepError("rejected", outcome.detail);
  return { hash, status: outcome.status };
}

/**
 * Who sent a transaction and at which nonce, by hash (a gift's funding recorded before the sender and nonce were
 * kept), or null when the node doesn't know it. Read-only.
 */
export async function txFacts(rpc: RpcClient, hash: Hex): Promise<{ from: Address; nonce: string; to: Address | null } | null> {
  const tx = await rpc.request<{ from?: string; nonce?: string; to?: string | null } | null>("eth_getTransactionByHash", [hash]);
  if (!tx?.from || !tx.nonce) return null;
  return { from: address(tx.from), nonce: fromQuantity(tx.nonce).toString(), to: tx.to ? address(tx.to) : null };
}
