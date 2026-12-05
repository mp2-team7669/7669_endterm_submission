// @pipeline zkapi-payment
/**
 * The ZKRoutstr vault's transactions (protocol v1 §8), Node's part only: the envelope and the broadcast. Rust builds
 * the call (src-tauri/src/zkapi/exit.rs: deposit, mutual close, escape, finalize), checks this envelope sends exactly
 * it to the pinned vault (signing/vault_check.rs) and signs; Node never chooses the calldata or the value.
 * Gas comes from eth_estimateGas on Sepolia itself: it prices state creation (EIP-8037), a local simulation does not.
 */
import { getAddress, isAddress, keccak256, parseTransaction, recoverTransactionAddress, serializeTransaction, type Hex, type TransactionSerializedEIP1559 } from "viem";
import { fromQuantity } from "../chain/encoding";
import type { RpcClient } from "../chain/rpc";
import { sendOnce, type BroadcastStatus } from "./broadcast";
import { readFees } from "./send";

/** Rust refuses more (signing/vault_check.rs gas_ceiling); estimates are padded by 20% up to this. */
const GAS_CAP = 1_000_000n;

const isEip1559 = (raw: Hex): raw is TransactionSerializedEIP1559 => raw.startsWith("0x02");

/** The unsigned transaction carrying Rust's `data` and `value` from `from` to the vault, simulated first. */
export async function prepareVault(rpc: RpcClient, vault: string, fromAddress: string, data: Hex, value: bigint): Promise<{ unsigned: Hex }> {
  if (!isAddress(fromAddress) || !isAddress(vault)) throw new Error("Not an account address.");
  const [from, to] = [getAddress(fromAddress), getAddress(vault)];
  const head = await rpc.request<{ number?: string } | null>("eth_getBlockByNumber", ["latest", false]);
  if (!head?.number) throw new Error("The RPC returned no latest block.");
  const tag = head.number;
  const call = { from, to, data, value: `0x${value.toString(16)}` };
  await rpc.request<Hex>("eth_call", [call, tag]);
  const [estimate, nonceHex, fees] = await Promise.all([
    rpc.request<string>("eth_estimateGas", [call, tag]),
    rpc.request<string>("eth_getTransactionCount", [from, "pending"]),
    readFees(rpc, tag),
  ]);
  const gas = (fromQuantity(estimate) * 12n) / 10n;
  if (gas > GAS_CAP) throw new Error("The vault call would need unexpectedly much gas. Nothing was prepared.");
  const unsigned = serializeTransaction({
    type: "eip1559",
    chainId: 11_155_111,
    nonce: Number(fromQuantity(nonceHex)),
    to,
    value,
    data,
    gas,
    maxFeePerGas: fees.maxFeePerGas,
    maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
  });
  return { unsigned };
}

/** Rust's signed vault transaction, checked again here (Sepolia, the vault, signed by `from`), then sent once. */
export async function broadcastVault(rpc: RpcClient, vault: string, fromAddress: string, raw: Hex): Promise<{ hash: Hex; status: BroadcastStatus }> {
  if (!isAddress(fromAddress) || !isAddress(vault) || !isEip1559(raw)) throw new Error("Only a signed vault transaction is broadcast here.");
  const tx = parseTransaction(raw);
  if (tx.type !== "eip1559" || tx.chainId !== 11_155_111 || tx.to?.toLowerCase() !== vault.toLowerCase()) {
    throw new Error("Only a signed vault transaction is broadcast here.");
  }
  if (getAddress(await recoverTransactionAddress({ serializedTransaction: raw })) !== getAddress(fromAddress)) {
    throw new Error("The vault transaction isn't signed by the chosen account.");
  }
  const hash = keccak256(raw);
  const outcome = await sendOnce(rpc, raw, hash);
  if (outcome.status === "rejected") throw new Error(outcome.detail);
  return { hash, status: outcome.status };
}
