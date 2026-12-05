/**
 * Small, dependency-free helpers for talking to contracts: hex <-> bigint conversion, ABI encoding
 * of the few calls we make (balanceOf, transfer, approve, Multicall3 aggregate3, ...), and decoding
 * of what comes back.
 *
 * We deliberately don't use viem here. Only the exact encodings we need are implemented, and each
 * decoder checks lengths so a malicious or broken RPC response throws instead of producing
 * a wrong number.
 *
 * Words are 32 bytes = 64 hex characters, without "0x", unless a function says otherwise.
 * Addresses are compared lowercase. EIP-55 checksums are not verified, because that needs keccak256.
 * TODO(security): add checksum validation for user-typed addresses (needs a keccak implementation).
 */

/** 4-byte function selectors (first 4 bytes of keccak256 of the signature). */
export const SELECTORS = {
  balanceOf: "0x70a08231", // balanceOf(address)
  decimals: "0x313ce567", // decimals()
  symbol: "0x95d89b41", // symbol()
  name: "0x06fdde03", // name()
  transfer: "0xa9059cbb", // transfer(address,uint256)
  approve: "0x095ea7b3", // approve(address,uint256)
  allowance: "0xdd62ed3e", // allowance(address,address)
  deposit: "0xd0e30db0", // WETH deposit()
  aggregate3: "0x82ad56cb", // Multicall3 aggregate3((address,bool,bytes)[])
  exactInputSingle: "0x04e45aaf", // SwapRouter02 exactInputSingle((address,address,uint24,address,uint256,uint256,uint160))
} as const;

/** keccak256("Transfer(address,address,uint256)"): topic 0 of every ERC-20 and ERC-721 Transfer. */
export const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

const MAX_UINT256 = (1n << 256n) - 1n;

/** Removes a leading "0x" if present. */
export function strip0x(hex: string): string {
  return hex.startsWith("0x") || hex.startsWith("0X") ? hex.slice(2) : hex;
}

/** True for "0x" + 40 hex characters. */
export function isAddress(value: string): boolean {
  return /^0x[0-9a-fA-F]{40}$/.test(value);
}

/** Validates an address and returns it lowercase (our one canonical form). Throws if invalid. */
export function normalizeAddress(value: string): string {
  if (!isAddress(value)) throw new Error("Invalid EVM address.");
  return value.toLowerCase();
}

/** bigint/number -> JSON-RPC quantity ("0x1a", never leading zeros). */
export function toQuantity(n: bigint | number): string {
  const v = BigInt(n);
  if (v < 0n) throw new Error("Quantity cannot be negative.");
  return `0x${v.toString(16)}`;
}

/** JSON-RPC quantity ("0x1a") -> bigint. Throws on anything that isn't hex. */
export function fromQuantity(hex: unknown): bigint {
  if (typeof hex !== "string" || !/^0x[0-9a-fA-F]+$/.test(hex)) throw new Error("Expected a hex quantity from the RPC.");
  return BigInt(hex);
}

/** Left-pads an address to one 32-byte word (no 0x). */
export function padAddress(address: string): string {
  return strip0x(normalizeAddress(address)).padStart(64, "0");
}

/** Encodes an unsigned integer as one 32-byte word (no 0x). */
export function padUint(n: bigint): string {
  if (n < 0n || n > MAX_UINT256) throw new Error("Value out of uint256 range.");
  return n.toString(16).padStart(64, "0");
}

/** An address as an indexed log topic ("0x" + 32-byte word). */
export function addressToTopic(address: string): string {
  return `0x${padAddress(address)}`;
}

/** An indexed log topic -> address (the last 20 bytes). Throws if the topic isn't 32 bytes. */
export function topicToAddress(topic: string): string {
  const h = strip0x(topic);
  if (!/^[0-9a-fA-F]{64}$/.test(h)) throw new Error("Malformed log topic.");
  return `0x${h.slice(24).toLowerCase()}`;
}

/** Builds calldata: selector + already-encoded 32-byte words. */
export function encodeCall(selector: string, words: string[] = []): string {
  for (const w of words) if (!/^[0-9a-fA-F]{64}$/.test(w)) throw new Error("encodeCall expects 64-hex-char words.");
  return `${selector}${words.join("")}`;
}

/** Reads the 32-byte word at a byte offset of hex data (no 0x) as a bigint. Throws if out of range. */
export function readWord(dataNo0x: string, byteOffset: number): bigint {
  const word = dataNo0x.slice(byteOffset * 2, byteOffset * 2 + 64);
  if (word.length !== 64) throw new Error("ABI data is shorter than expected.");
  return BigInt(`0x${word}`);
}

/** Decodes a single uint256 return value (e.g. balanceOf). Throws on empty/short data. */
export function decodeUint(data: string): bigint {
  return readWord(strip0x(data), 0);
}

/** A bigint that must fit in a JS number (offsets, lengths). */
function toSafeNumber(v: bigint, max = 1_000_000): number {
  if (v > BigInt(max)) throw new Error("ABI offset/length is unreasonably large.");
  return Number(v);
}

/** Hex (no 0x) -> UTF-8 text. Invalid sequences become U+FFFD instead of throwing. */
function hexToUtf8(hexNo0x: string): string {
  const bytes = new Uint8Array(hexNo0x.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hexNo0x.slice(i * 2, i * 2 + 2), 16);
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}

/**
 * Decodes a `string` return value (name(), symbol()). Also accepts the old bytes32 style some
 * tokens use (e.g. MKR). The result is raw, UNTRUSTED text: always pass it through
 * safety.ts sanitizeTokenMeta() before showing it or giving it to the model.
 */
export function decodeString(data: string, maxBytes = 256): string {
  const h = strip0x(data);
  if (h.length === 0) return "";
  if (h.length === 64) return hexToUtf8(h.replace(/(00)+$/, "")); // bytes32 style
  const offset = toSafeNumber(readWord(h, 0));
  const length = toSafeNumber(readWord(h, offset));
  const start = (offset + 32) * 2;
  const body = h.slice(start, start + Math.min(length, maxBytes) * 2);
  if (body.length !== Math.min(length, maxBytes) * 2) throw new Error("ABI string is shorter than its length.");
  return hexToUtf8(body);
}

/** One call inside a Multicall3 aggregate3 batch. */
export interface Call3 {
  target: string;
  callData: string; // 0x-prefixed
  /** If true, a failing call returns success=false instead of failing the whole batch. */
  allowFailure?: boolean;
}

/** Result of one call inside aggregate3. */
export interface Call3Result {
  success: boolean;
  returnData: string; // 0x-prefixed
}

/** Encodes Multicall3 aggregate3(Call3[]) calldata. */
export function encodeAggregate3(calls: Call3[]): string {
  const tuples = calls.map((c) => {
    const data = strip0x(c.callData);
    if (data.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(data)) throw new Error("Call data must be whole bytes of hex.");
    const len = data.length / 2;
    const padded = data.padEnd(Math.ceil(len / 32) * 64, "0");
    // (address target, bool allowFailure, offset-to-bytes = 3 words, bytes length, bytes data)
    return padAddress(c.target) + padUint((c.allowFailure ?? true) ? 1n : 0n) + padUint(96n) + padUint(BigInt(len)) + padded;
  });
  let offset = calls.length * 32; // first tuple starts right after the offsets
  const offsets = tuples.map((t) => {
    const o = padUint(BigInt(offset));
    offset += t.length / 2;
    return o;
  });
  return SELECTORS.aggregate3 + padUint(32n) + padUint(BigInt(calls.length)) + offsets.join("") + tuples.join("");
}

/** Decodes the (bool success, bytes returnData)[] that aggregate3 returns. Throws on malformed data. */
export function decodeAggregate3(data: string, expectedCount?: number): Call3Result[] {
  const h = strip0x(data);
  const arrayOffset = toSafeNumber(readWord(h, 0));
  const count = toSafeNumber(readWord(h, arrayOffset), 10_000);
  if (expectedCount !== undefined && count !== expectedCount) throw new Error("Multicall returned the wrong number of results.");
  const base = arrayOffset + 32;
  const results: Call3Result[] = [];
  for (let i = 0; i < count; i++) {
    const tuple = base + toSafeNumber(readWord(h, base + i * 32));
    const success = readWord(h, tuple) === 1n;
    const bytesAt = tuple + toSafeNumber(readWord(h, tuple + 32));
    const len = toSafeNumber(readWord(h, bytesAt));
    const body = h.slice((bytesAt + 32) * 2, (bytesAt + 32 + len) * 2);
    if (body.length !== len * 2) throw new Error("Multicall return data is shorter than its length.");
    results.push({ success, returnData: `0x${body}` });
  }
  return results;
}
