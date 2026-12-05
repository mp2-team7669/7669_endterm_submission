import { decodeFunctionResult, encodeFunctionData, getAddress, namehash, parseAbi, size, sliceHex, stringToBytes, toHex, zeroAddress, type Hex } from "viem";
import { normalize } from "viem/ens";
import { RpcError, type RpcClient } from "./rpc";
import type { Platform } from "../platform/types";

/**
 * ENS names on Sepolia, only through ENS's own Universal Resolver (never a registry directly). It is
 * the one every ENS client uses: since 2026-10-01 it runs ENS v2, which hands names not yet in v2 to
 * v1, as on mainnet. Other v2 deployments on Sepolia (contracts-v2 `main` still lists a June one,
 * 0x85ed…, that accepts registrations) are never read: a name registered only there would resolve
 * for PAWS and for no one else.
 *
 * The resolver is a proxy ENS can repoint (it did on 2026-10-01). The wallet core's lookup reads
 * where it points (`resolverNotice`) and says so when that differs from what was reviewed here.
 */

/** ENS's Universal Resolver (same address on mainnet). */
export const ENS_UNIVERSAL_RESOLVER = "0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe";
/** Where it pointed when reviewed (2026-11-30): ManagedUniversalResolverProxy, then UniversalResolverV2 (contracts-v2 PR #460). */
export const ENS_RESOLVER_CHAIN = ["0x6d80F2172CFdEc5730fE683860C33d26fC42e6F1", "0x24e1d8e068620b647ca097f961a61055f4f42d72"] as const;
/** The v1 registry. Not read here. */
export const ENS_REGISTRY = "0x00000000000C2E074eC69A0dFb2997BA6C7d2e1e";
/** ERC-1967 implementation slot. */
const IMPLEMENTATION_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";

/** Ethereum's coin type (ENSIP-9): Sepolia names hold their address under it, as on mainnet. */
const COIN_ETH = 60n;
const MAX_NAME_BYTES = 255;

const urAbi = parseAbi([
  "function resolve(bytes name, bytes data) view returns (bytes result, address resolver)",
  "function reverse(bytes lookupAddress, uint256 coinType) view returns (string primary, address resolver, address reverseResolver)",
]);
const addrAbi = parseAbi(["function addr(bytes32 node) view returns (address)"]);

/** Universal Resolver errors that mean "this name has no address", as opposed to "couldn't tell". */
const NO_ADDRESS = new Set([
  "0x77209fe8", // ResolverNotFound(bytes)
  "0x1e9535f2", // ResolverNotContract(bytes,address)
  "0x7b1c461b", // UnsupportedResolverProfile(bytes4)
]);
/** OffchainLookup(address,string[],bytes,bytes4,bytes) (EIP-3668): the answer lives on a gateway. */
const OFFCHAIN_LOOKUP = "0x556f1830";

export type EnsErrorCode = "invalid_name" | "offchain" | "malformed";

export class EnsError extends Error {
  constructor(
    readonly code: EnsErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "EnsError";
  }
}

export interface EnsLookup {
  /** The name as ENS reads it (ENSIP-15 normalised). */
  name: string;
  address: string | null;
}

/**
 * The ENSIP-15 form of a `.eth` name, or EnsError("invalid_name"). Refuses what ENS refuses (mixed
 * scripts, invisible characters, look-alike characters, empty labels), names outside `.eth`, and names
 * over 255 bytes.
 */
export function normalizeEnsName(name: string): string {
  let n: string;
  try {
    n = normalize(name.trim());
  } catch {
    throw new EnsError("invalid_name", "That isn't a valid ENS name.");
  }
  if (!n.endsWith(".eth") || n === "eth") throw new EnsError("invalid_name", "PAWS reads only .eth names.");
  if (stringToBytes(n).length > MAX_NAME_BYTES) throw new EnsError("invalid_name", "That ENS name is too long.");
  return n;
}

/** DNS wire format (ENSIP-10): each label as length byte + bytes, then a zero byte. */
function dnsEncode(name: string): Hex {
  const parts = name.split(".").map((l) => stringToBytes(l));
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length + 1, 1));
  let i = 0;
  for (const p of parts) {
    out[i++] = p.length;
    out.set(p, i);
    i += p.length;
  }
  return toHex(out);
}

/** The 4-byte selector of a call's revert data, if the error carries any. */
function revertSelector(e: unknown): string | null {
  if (!(e instanceof RpcError)) return null;
  // providers send it as `data` or nested as `data.data`
  const d = e.data;
  const hex = typeof d === "string" ? d : d && typeof d === "object" && "data" in d && typeof d.data === "string" ? d.data : null;
  return hex && /^0x[0-9a-fA-F]{8}/.test(hex) ? hex.slice(0, 10).toLowerCase() : null;
}

/** The Universal Resolver's address for `name` (normalised), or null when it has none. */
async function resolveAddress(rpc: RpcClient, name: string): Promise<string | null> {
  const call = encodeFunctionData({ abi: addrAbi, functionName: "addr", args: [namehash(name)] });
  const data = encodeFunctionData({ abi: urAbi, functionName: "resolve", args: [dnsEncode(name), call] });
  let out: Hex;
  try {
    out = await rpc.request<Hex>("eth_call", [{ to: ENS_UNIVERSAL_RESOLVER, data }, "latest"]);
  } catch (e) {
    const sel = revertSelector(e);
    if (sel === OFFCHAIN_LOOKUP) throw new EnsError("offchain", `${name} is answered by a server outside Ethereum, which PAWS doesn't contact.`);
    if (sel && NO_ADDRESS.has(sel)) return null;
    throw e;
  }
  let result: Hex;
  try {
    [result] = decodeFunctionResult({ abi: urAbi, functionName: "resolve", data: out });
  } catch {
    throw new EnsError("malformed", `ENS gave an answer for ${name} that PAWS can't read.`);
  }
  // exactly one ABI word holding a 20-byte address: anything else is refused, not trimmed
  if (size(result) !== 32 || BigInt(sliceHex(result, 0, 12)) !== 0n) throw new EnsError("malformed", `ENS gave an answer for ${name} that PAWS can't read.`);
  const address = getAddress(sliceHex(result, 12));
  return address === zeroAddress ? null : address;
}

/**
 * The address `name` points to on Sepolia. Throws EnsError when the name is invalid, offchain or the
 * answer unreadable; a network or verification failure is rethrown, never read as "no address".
 */
export async function lookupEns(rpc: RpcClient, name: string): Promise<EnsLookup> {
  const n = normalizeEnsName(name);
  return { name: n, address: await resolveAddress(rpc, n) };
}

/**
 * Null while ENS's Universal Resolver still points where it did when PAWS was reviewed; otherwise a
 * sentence for the review. A repoint is ENS's to make (it isn't refused), but the user should know.
 */
export async function resolverNotice(rpc: RpcClient): Promise<string | null> {
  const chain: string[] = [];
  let at = ENS_UNIVERSAL_RESOLVER;
  for (let i = 0; i < ENS_RESOLVER_CHAIN.length; i++) {
    const slot = await rpc.request<Hex>("eth_getStorageAt", [at, IMPLEMENTATION_SLOT, "latest"]);
    at = getAddress(sliceHex(slot, 12));
    chain.push(at);
  }
  return chain.every((a, i) => a.toLowerCase() === ENS_RESOLVER_CHAIN[i]!.toLowerCase())
    ? null
    : `ENS has changed the resolver PAWS reads names through (it now runs ${chain.at(-1)}, not the one PAWS was checked against). The name is still ENS's answer; check the address.`;
}

/** The address an ENS name points to on Sepolia, or null (also for any name PAWS refuses). */
export async function resolveEns(rpc: RpcClient & Pick<Platform["rpc"], "resolveEns">, name: string): Promise<string | null> {
  if (rpc.resolveEns) return rpc.resolveEns(name);
  try {
    return (await lookupEns(rpc, name)).address;
  } catch (e) {
    if (e instanceof EnsError) return null;
    throw e;
  }
}

/**
 * The primary ENS name of `address`, only when that name is in ENSIP-15 form and points back to
 * `address` through lookupEns. Anything else, including a failed lookup, is null.
 */
export async function reverseEns(rpc: RpcClient, address: string): Promise<string | null> {
  const a = getAddress(address);
  const data = encodeFunctionData({ abi: urAbi, functionName: "reverse", args: [a, COIN_ETH] });
  let claimed: string;
  try {
    [claimed] = decodeFunctionResult({ abi: urAbi, functionName: "reverse", data: await rpc.request<Hex>("eth_call", [{ to: ENS_UNIVERSAL_RESOLVER, data }, "latest"]) });
  } catch (e) {
    if (e instanceof RpcError) return null; // no primary name, or one ENS itself couldn't confirm
    throw e;
  }
  if (!claimed) return null;
  try {
    if (normalizeEnsName(claimed) !== claimed) return null;
    return (await lookupEns(rpc, claimed)).address === a ? claimed : null;
  } catch (e) {
    if (e instanceof EnsError) return null;
    throw e;
  }
}
