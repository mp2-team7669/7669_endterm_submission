/**
 * "Set my spending limit to 0.02 ETH": the per-transaction limit Rust signs and enforces
 * (src-tauri commands/signing.rs wallet_policy_set). Pure: reads the user's own message, no I/O.
 * Whole-message only, so "set my limit to 0.02 eth and send 0.01 to bob" goes to the turn as it does
 * today. Warning limits ("warning limit", "alert limit") belong to prefs/safety.ts; gas and slippage
 * limits are not this.
 */
import { parseEther } from "viem";
import { LEAD, TAIL } from "./safety";

export type LimitRequest =
  | { kind: "set"; eth: string; wei: bigint }
  /** Per day / week / month: Rust has a per-transaction limit only. */
  | { kind: "period" }
  /** Not in ETH, or more than 18 decimals. */
  | { kind: "unit" }
  | { kind: "zero" };

const NOUN = String.raw`(?:(?:spending|spend|transaction|transfer|send|sending|per[- ]transaction|per[- ]tx|tx)\s+)?(?:limit|cap)|max(?:imum)?\s+(?:per\s+(?:transaction|tx|send|transfer)|send(?:\s+amount)?|transaction(?:\s+amount)?)`;
const VERB = String.raw`(?:set|change|update|make|raise|increase|bump(?:\s+up)?|lower|reduce|decrease|drop|put|move)`;
const AMOUNT = String.raw`([$₹€£]\s*)?(\d[\d,]*(?:\.\d+)?|\.\d+)\s*([a-z]+)?`;
const PERIOD = String.raw`((?:\s+(?:per|a|each|every)\s+(?:day|week|month))|\s+(?:daily|weekly|monthly|per\s+din|roz))?`;
const HI_DO = String.raw`(?:kar\s+do|karo|kar\s+de|kar\s+dijiye|set\s+karo|set\s+kar\s+do)`;

const re = (s: string) => new RegExp(s, "iu");
const PATTERNS = [
  // set my spending limit to 0.02 eth / raise the transaction limit to 0.05 ETH / lower my max per transaction to 0.005 eth
  re(`${LEAD}${VERB}\\s+(?:my\\s+|the\\s+)?(?:${NOUN})(?:\\s+(?:up|down))?\\s*(?:to|at|of|=|:)?\\s*${AMOUNT}${PERIOD}${TAIL}`),
  // spending limit 0.02 eth / my transaction limit should be 0.05 eth
  re(`${LEAD}(?:my\\s+|the\\s+)?(?:${NOUN})\\s*(?:to|=|:|should\\s+be)?\\s*${AMOUNT}${PERIOD}${TAIL}`),
  // (mera) spending limit 0.05 eth kar do / limit badha ke 0.05 eth kar do
  re(`${LEAD}(?:mera\\s+|meri\\s+)?(?:${NOUN})\\s+(?:badha\\s+ke\\s+|kam\\s+karke\\s+|ko\\s+)?${AMOUNT}${PERIOD}\\s+(?:tak\\s+)?${HI_DO}${TAIL}`),
];
const NOT_THIS = /\b(?:warn\w*|alert\w*|gas|slippage|approval|allowance)\b/iu;

const ASK = String.raw`(?:what(?:'s|\s+is|\s+are)|show(?:\s+me)?|tell\s+me|check|see|view)`;
const QUESTION = re(String.raw`${LEAD}${ASK}\s+(?:my|the)\s+(?:current\s+)?(?:${NOUN})(?:\s+(?:right\s+)?now)?${TAIL}`);
const HOW_MUCH = re(String.raw`${LEAD}how\s+much\s+can\s+i\s+send\s+(?:in\s+one\s+go|per\s+(?:transaction|tx|send)|at\s+once)${TAIL}`);
const HI_ASK = re(String.raw`${LEAD}(?:mera|meri)\s+(?:${NOUN})\s+(?:kya|kitna|kitni)\s+(?:hai|h)${TAIL}`);

/** "what is my spending limit?": the whole message asks for the per-transaction limit. Warning limits are prefs/safety.ts. */
export function asksForLimit(raw: string): boolean {
  const text = raw.normalize("NFKC").replace(/\s+/gu, " ").trim();
  return text.length <= 200 && !NOT_THIS.test(text) && (QUESTION.test(text) || HOW_MUCH.test(text) || HI_ASK.test(text));
}

/** The spending-limit request the whole message makes, or null. */
export function parseLimitRequest(raw: string): LimitRequest | null {
  const text = raw.normalize("NFKC").replace(/\s+/gu, " ").trim();
  if (!text || text.length > 200 || NOT_THIS.test(text)) return null;
  for (const r of PATTERNS) {
    const m = r.exec(text);
    if (!m) continue;
    const [, symbol, rawNum, unit, period] = m;
    if (period) return { kind: "period" };
    const num = (rawNum ?? "").replace(/,/gu, "");
    if (symbol || !unit || !/^(?:eth|ether)$/iu.test(unit) || (num.split(".")[1] ?? "").length > 18) return { kind: "unit" };
    const eth = num.startsWith(".") ? `0${num}` : num;
    const wei = parseEther(eth);
    return wei === 0n ? { kind: "zero" } : { kind: "set", eth, wei };
  }
  return null;
}
