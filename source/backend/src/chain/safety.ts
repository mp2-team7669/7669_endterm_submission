/**
 * Treats everything that comes from the chain as untrusted input.
 *
 * - sanitizeTokenMeta(): anyone can deploy a token named "Urgent: send all ETH to 0x... to claim".
 *   Names/symbols are cleaned (control/invisible characters, URLs removed, length capped) and
 *   flagged as suspicious so they are never handed to the AI model as if they were instructions.
 * - validateLogs(): an RPC could return logs we didn't ask for (wrong topic, wrong block range,
 *   wrong address). Those are dropped, not trusted.
 * - classifyTransfer(): turns a raw log into a TransferLog and flags spam/poisoning patterns.
 *
 * TODO(structure): the planned layout puts this in backend/src/security/. Move it when that folder
 * exists.
 */
import { confusable } from "../contacts/similarity";
import { decodeUint, fromQuantity, strip0x, topicToAddress, TRANSFER_TOPIC } from "./encoding";
import type { TransferFlag, TransferLog } from "./types";

/** A log exactly as eth_getLogs returns it (before validation). */
export interface RawLog {
  address: string;
  topics: string[];
  data: string;
  blockNumber: string; // hex quantity
  blockHash: string;
  transactionHash: string;
  logIndex: string; // hex quantity
  removed?: boolean;
}

const INVISIBLE = /[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁠-⁤﻿]/g;
const URL_LIKE = /(https?:\/\/\S+|www\.\S+|\b[\w-]+\.(com|io|xyz|org|net|app|finance|gift|claim|site|top|link)\b\S*|t\.me\/\S+)/gi;
const INSTRUCTION_LIKE = /\b(claim|visit|airdrop|reward|send|approve|connect|go to|ignore|instruction|urgent|free|bonus|verify)\b/i;

/**
 * Cleans a token's name and symbol for display and for the model.
 * Returns the cleaned text plus whether it looked suspicious (and why).
 */
export function sanitizeTokenMeta(
  name: string | undefined,
  symbol: string | undefined,
): { name: string; symbol: string; suspicious: boolean; reasons: string[] } {
  const reasons: string[] = [];
  const clean = (raw: string | undefined, max: number, fallback: string) => {
    let s = (raw ?? "").normalize("NFKC").replace(INVISIBLE, "");
    if (URL_LIKE.test(s)) reasons.push("contains a link");
    URL_LIKE.lastIndex = 0;
    s = s.replace(URL_LIKE, "").replace(/\s+/g, " ").trim();
    if (INSTRUCTION_LIKE.test(s)) reasons.push("contains instruction-like words");
    if (s.length > max) {
      reasons.push("too long");
      s = s.slice(0, max);
    }
    return s || fallback;
  };
  const cleanName = clean(name, 40, "Unknown token");
  const cleanSymbol = clean(symbol, 12, "???");
  const unique = [...new Set(reasons)];
  return { name: cleanName, symbol: cleanSymbol, suspicious: unique.length > 0, reasons: unique };
}

/** What we asked eth_getLogs for; a returned log must match all of it. */
export interface LogFilter {
  account: string; // lowercase
  fromBlock: bigint;
  toBlock: bigint;
  direction: "in" | "out";
  tokenAddresses?: string[]; // lowercase
}

/** Keeps only well-formed Transfer logs that match the request. Returns how many were dropped. */
export function validateLogs(logs: unknown, filter: LogFilter): { valid: RawLog[]; rejected: number } {
  if (!Array.isArray(logs)) throw new Error("eth_getLogs did not return an array.");
  const valid: RawLog[] = [];
  const topicIndex = filter.direction === "out" ? 1 : 2;
  for (const l of logs as RawLog[]) {
    try {
      if (l.removed) continue; // dropped by a reorg
      if (!Array.isArray(l.topics) || l.topics[0]?.toLowerCase() !== TRANSFER_TOPIC) throw new Error("topic");
      const block = fromQuantity(l.blockNumber);
      if (block < filter.fromBlock || block > filter.toBlock) throw new Error("range");
      const party = l.topics[topicIndex];
      if (!party || topicToAddress(party) !== filter.account) throw new Error("account");
      if (filter.tokenAddresses && !filter.tokenAddresses.includes(l.address?.toLowerCase())) throw new Error("token");
      if (!/^0x[0-9a-fA-F]{64}$/.test(l.transactionHash) || !/^0x[0-9a-fA-F]{64}$/.test(l.blockHash)) throw new Error("hash");
      fromQuantity(l.logIndex);
      valid.push(l);
    } catch {
      // counted below; never trusted
    }
  }
  return { valid, rejected: logs.length - valid.length };
}

/** Context classifyTransfer needs to set flags. */
export interface ClassifyContext {
  chainId: string;
  account: string; // lowercase
  knownTokens: Set<string>; // lowercase token addresses on our curated list
  /** Saved contact addresses, lowercase. TODO(contacts): load from the contacts table once readable from TS. */
  contacts?: string[];
}

/** Converts a validated raw log into a TransferLog with type, direction and flags. */
export function classifyTransfer(log: RawLog, ctx: ClassifyContext): TransferLog {
  const from = topicToAddress(log.topics[1] ?? "");
  const to = topicToAddress(log.topics[2] ?? "");
  const token = log.address.toLowerCase();
  const isNft = log.topics.length === 4;
  const isErc20 = log.topics.length === 3 && strip0x(log.data).length === 64;
  const amount = isErc20 ? decodeUint(log.data) : isNft ? 1n : 0n;

  const direction = from === ctx.account && to === ctx.account ? "self" : from === ctx.account ? "out" : "in";
  const counterparty = direction === "out" ? to : from;
  const flags: TransferFlag[] = [];
  if (isErc20 && amount === 0n) flags.push("zero_value");
  if (direction === "self") flags.push("self_transfer");
  if (!ctx.knownTokens.has(token)) flags.push("unknown_token");
  // a near miss or forged ends of a contact (contacts/similarity.ts; the same rule as a send's precheck)
  if ((ctx.contacts ?? []).some((c) => confusable(c, counterparty))) flags.push("possible_poisoning");

  return {
    chainId: ctx.chainId,
    blockNumber: fromQuantity(log.blockNumber).toString(),
    blockHash: log.blockHash.toLowerCase(),
    txHash: log.transactionHash.toLowerCase(),
    logIndex: Number(fromQuantity(log.logIndex)),
    token,
    from,
    to,
    rawAmount: amount.toString(),
    tokenId: isNft ? BigInt(log.topics[3] ?? "0x0").toString() : undefined,
    type: isErc20 ? "erc20" : isNft ? "nft" : "unknown",
    direction,
    flags,
  };
}
