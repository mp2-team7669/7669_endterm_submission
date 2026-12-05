// @pipeline sign
/**
 * The chain reads behind stealth addresses (ERC-5564 / ERC-6538). Node only fetches; Rust holds the keys
 * and decides (frontend/src-tauri/src/signing/stealth.rs):
 *   - a contact's meta-address from the ERC-6538 registry (one eth_call about that contact, on its circuit);
 *   - every scheme-1 announcement in a block range. The filter names only the Announcer and the scheme,
 *     never one of the user's addresses, so the provider learns nothing about which payments are theirs.
 * Announcements are untrusted: a fake one costs its sender gas and can never make Rust treat an address as
 * the user's (the address must derive from the user's keys).
 */
import { decodeAbiParameters, decodeFunctionData, decodeFunctionResult, encodeFunctionData, getAddress, isAddress, isHex, keccak256, parseAbi, parseTransaction, recoverTransactionAddress, serializeTransaction, toHex, type Address, type Hex, type TransactionSerializedEIP1559 } from "viem";
import { fromQuantity, toQuantity } from "../chain/encoding";
import { isRangeTooLargeError, type RpcClient } from "../chain/rpc";
import { z } from "zod";
import { ANNOUNCER } from "./batch";
import { sendOnce, type BroadcastStatus } from "./broadcast";
import { readFees } from "./send";

/** The ERC-6538 registry (singleton; on Sepolia 3,147 bytes, code hash 0x6d369f37…4348, checked 2026-11-30). */
export const REGISTRY: Address = "0x6538E6bf4B0eBd30A8Ea093027Ac2422ce5d6538";
const SCHEME_ID = 1n;
const registryAbi = parseAbi(["function stealthMetaAddressOf(address registrant, uint256 schemeId) view returns (bytes)"]);
export const ANNOUNCEMENT_TOPIC = keccak256(toHex("Announcement(uint256,address,address,bytes,bytes)"));
const SCHEME_TOPIC = toHex(SCHEME_ID, { size: 32 });
/** Most blocks one scan may ask for (the scanner walks forward in calls of at most this). */
export const MAX_SCAN_BLOCKS = 50_000n;
const FIRST_CHUNK = 10_000n;
const MIN_CHUNK = 16n;

/** The meta-address `account` registered under scheme 1, as hex bytes, or null if none. */
export async function readMetaAddress(rpc: RpcClient, account: Address, block: Hex | "latest" = "latest"): Promise<Hex | null> {
  const data = encodeFunctionData({ abi: registryAbi, functionName: "stealthMetaAddressOf", args: [account, SCHEME_ID] });
  const raw = await rpc.request<Hex>("eth_call", [{ to: REGISTRY, data }, block]);
  const meta = decodeFunctionResult({ abi: registryAbi, functionName: "stealthMetaAddressOf", data: raw });
  return meta === "0x" ? null : meta;
}

export interface Announced {
  block: string;
  txHash: Hex;
  logIndex: string;
  stealth: Address;
  caller: Address;
  ephemeral: Hex;
  metadata: Hex;
}

const topicAddress = (t: unknown): Address | null => {
  if (typeof t !== "string" || !/^0x0{24}[0-9a-fA-F]{40}$/.test(t)) return null;
  const a = `0x${t.slice(26)}`;
  return isAddress(a) ? getAddress(a) : null;
};

const logSchema = z.object({
  address: z.string(),
  topics: z.array(z.string()),
  data: z.custom<Hex>((v) => isHex(v)),
  transactionHash: z.custom<Hex>((v) => isHex(v) && v.length === 66),
  blockNumber: z.string().regex(/^0x[0-9a-fA-F]+$/),
  logIndex: z.string().regex(/^0x[0-9a-fA-F]+$/),
});

/** One log, exactly as asked for, or null (dropped: a provider's malformed or off-filter log). */
function parse(log: unknown, from: bigint, to: bigint): Announced | null {
  const l = logSchema.safeParse(log);
  if (!l.success) return null;
  const { address, topics, data, transactionHash, blockNumber, logIndex } = l.data;
  if (address.toLowerCase() !== ANNOUNCER.toLowerCase()) return null;
  if (topics.length !== 4 || topics[0] !== ANNOUNCEMENT_TOPIC || topics[1] !== SCHEME_TOPIC) return null;
  const stealth = topicAddress(topics[2]);
  const caller = topicAddress(topics[3]);
  const block = fromQuantity(blockNumber);
  if (!stealth || !caller || block < from || block > to) return null;
  try {
    const [ephemeral, metadata] = decodeAbiParameters([{ type: "bytes" }, { type: "bytes" }], data);
    return { block: blockNumber, txHash: transactionHash, logIndex, stealth, caller, ephemeral, metadata };
  } catch {
    return null;
  }
}

/**
 * Every scheme-1 announcement in [fromBlock, toBlock], oldest first, in adaptive chunks (halved when the
 * provider says the range is too large). Rust filters them with the viewing key.
 */
export async function readAnnouncements(rpc: RpcClient, fromBlock: bigint, toBlock: bigint): Promise<{ announcements: Announced[]; dropped: number }> {
  if (fromBlock < 0n || toBlock < fromBlock || toBlock - fromBlock + 1n > MAX_SCAN_BLOCKS) throw new Error("Invalid announcement range.");
  const announcements: Announced[] = [];
  let dropped = 0;
  let chunk = FIRST_CHUNK;
  for (let start = fromBlock; start <= toBlock; ) {
    const end = start + chunk - 1n < toBlock ? start + chunk - 1n : toBlock;
    let raw: unknown;
    try {
      raw = await rpc.request<unknown>("eth_getLogs", [{ address: ANNOUNCER, topics: [ANNOUNCEMENT_TOPIC, SCHEME_TOPIC], fromBlock: toQuantity(start), toBlock: toQuantity(end) }]);
    } catch (e) {
      if (isRangeTooLargeError(e) && chunk > MIN_CHUNK) {
        chunk /= 2n;
        continue;
      }
      throw e;
    }
    if (!Array.isArray(raw)) throw new Error("eth_getLogs did not return a list.");
    for (const log of raw) {
      const a = parse(log, start, end);
      if (a) announcements.push(a);
      else dropped++;
    }
    start = end + 1n;
  }
  return { announcements, dropped };
}

const isEip1559 = (raw: Hex): raw is TransactionSerializedEIP1559 => raw.startsWith("0x02");
const registerAbi = parseAbi(["function registerKeys(uint256 schemeId, bytes stealthMetaAddress)"]);
/** Gas for registerKeys normally stays below this (Rust enforces REGISTER_MAX_GAS unless allowHighGas is set). */
const REGISTER_GAS_CAP = 200_000n;
const REGISTER_HIGH_GAS_CAP = 1_500_000n;

/**
 * The unsigned `registerKeys(1, meta)` from `from` (the wallet's main account) to the registry, simulated
 * first. Rust checks the bytes are exactly that call and signs; `broadcastRegister` sends it.
 */
export async function prepareRegister(rpc: RpcClient, fromAddress: string, meta: Hex, allowHighGas = false): Promise<{ unsigned: Hex }> {
  if (!isAddress(fromAddress)) throw new Error("Not an account address.");
  const from = getAddress(fromAddress);
  if (!/^0x[0-9a-fA-F]{132}$/.test(meta)) throw new Error("A meta-address is 66 bytes.");
  const data = encodeFunctionData({ abi: registerAbi, functionName: "registerKeys", args: [SCHEME_ID, meta] });
  const head = await rpc.request<{ number?: string } | null>("eth_getBlockByNumber", ["latest", false]);
  if (!head?.number) throw new Error("The RPC returned no latest block.");
  const tag = head.number;
  await rpc.request<Hex>("eth_call", [{ from, to: REGISTRY, data }, tag]);
  const [estimate, nonceHex, fees] = await Promise.all([
    rpc.request<string>("eth_estimateGas", [{ from, to: REGISTRY, data, value: "0x0" }, tag]),
    rpc.request<string>("eth_getTransactionCount", [from, "pending"]),
    readFees(rpc, tag),
  ]);
  const gas = (fromQuantity(estimate) * 12n) / 10n;
  const cap = allowHighGas ? REGISTER_HIGH_GAS_CAP : REGISTER_GAS_CAP;
  if (gas > cap) {
    throw new Error(
      `Registering would need unexpectedly much gas (${gas.toString()} gas vs ${cap.toString()} cap). Nothing was prepared.`,
    );
  }
  const unsigned = serializeTransaction({
    type: "eip1559",
    chainId: 11_155_111,
    nonce: Number(fromQuantity(nonceHex)),
    to: REGISTRY,
    value: 0n,
    data,
    gas,
    maxFeePerGas: fees.maxFeePerGas,
    maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
  });
  return { unsigned };
}

/** Rust's signed registration, checked again here (the registry, no ETH, registerKeys, signed by `from`), then sent once. */
export async function broadcastRegister(rpc: RpcClient, fromAddress: string, raw: Hex): Promise<{ hash: Hex; status: BroadcastStatus }> {
  if (!isAddress(fromAddress)) throw new Error("Not an account address.");
  if (!isEip1559(raw)) throw new Error("Only the wallet's own stealth registration is broadcast here.");
  const tx = parseTransaction(raw);
  const call = tx.data ? decodeFunctionData({ abi: registerAbi, data: tx.data }) : null;
  if (tx.type !== "eip1559" || tx.chainId !== 11_155_111 || tx.to?.toLowerCase() !== REGISTRY.toLowerCase() || (tx.value ?? 0n) !== 0n || call?.functionName !== "registerKeys") {
    throw new Error("Only the wallet's own stealth registration is broadcast here.");
  }
  if (getAddress(await recoverTransactionAddress({ serializedTransaction: raw })) !== getAddress(fromAddress)) {
    throw new Error("The registration isn't signed by the wallet's main account.");
  }
  const hash = keccak256(raw);
  const outcome = await sendOnce(rpc, raw, hash);
  if (outcome.status === "rejected") throw new Error(outcome.detail);
  return { hash, status: outcome.status };
}
