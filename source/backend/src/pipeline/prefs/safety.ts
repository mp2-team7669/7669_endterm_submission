/**
 * Stricter-only safety settings from chat: the rule-based extractor (docs/tasks/app-wiring-and-memory.md
 * §6, Phase 4). Pure: it reads the user's own message and nothing else, and does no I/O. Whether a
 * statement is saved is decided in pipeline/harness/appSafety.ts (it knows the saved values).
 *
 * Why rules and not a classifier: neither the intent classifier nor the preference SVM recognises
 * these messages (2026-11-24: "warn me if it's more than 0.005 ETH" → get_price, the Hinglish ones →
 * unauthorized_action; the SVM accepts 1 of 10). DECISION(confirmation-style-intent).
 *
 * Recognised, per clause:
 *   - set:     always_full_address, warn_new_recipient, warn_above (an ETH amount)
 *   - unit:    a warning limit in anything but ETH ("warn me above $10"): asked again in ETH
 *   - loosen:  turning off the PIN, the review or a confirmation, auto-approval, turning a warning
 *              off, or showing short addresses again. Never saved; a fixed refusal.
 * Loosening patterns are checked first, so "don't warn me about new people" is never a "set".
 * Set patterns are strict (a whole clause, and a setting cue: a warn verb, or "always / before
 * sending / hamesha" for the full address), so "show me the full address of my wallet" is a question
 * for the pipeline, not a setting.
 */
import { parseEther } from "viem";
import { splitClauses, type Clause } from "./contacts";

export type SafetyBoolKey = "always_full_address" | "warn_new_recipient";

export type SafetyStatement =
  | { kind: "set_bool"; key: SafetyBoolKey; clause: number }
  /** `eth` as the user wrote it (normalised), `wei` its value. */
  | { kind: "set_threshold"; eth: string; wei: bigint; clause: number }
  /** A warning limit in another unit, or with none. */
  | { kind: "threshold_unit"; clause: number }
  /**
   * protection: the PIN, the review, confirmations, auto-approval. warning: a warning or the full-address
   * setting; `target` is the one it names, if any ("stop warning me about new recipients").
   */
  | { kind: "loosen"; what: "protection" | "warning"; target?: SafetyBoolKey | "warn_above_wei"; clause: number };

export interface SafetyParse {
  clauses: Clause[];
  statements: SafetyStatement[];
  /** The rest of the message, the user's own text without the safety clauses ("" if none). */
  remainder: string;
}

// ---- building blocks ---------------------------------------------------------------------------------

export const LEAD = String.raw`^\s*(?:(?:please|pls|plz|kindly|hey|also|and|ok|okay|so)\s*,?\s+)*(?:(?:can|could|would|will)\s+you\s+(?:please\s+)?)?(?:i\s+want\s+you\s+to\s+|i'?d\s+like\s+you\s+to\s+)?(?:(?:from\s+now\s+on|going\s+forward|in\s+future|in\s+the\s+future|ab\s+se|aage\s+se)\s*,?\s*)?(?:(?:please|pls|plz)\s+)?`;
export const TAIL = String.raw`\s*,?\s*(?:(?:please|pls|plz|thanks|thank\s+you|from\s+now\s+on|going\s+forward|in\s+future|always|every\s*time|each\s+time|bhai|yaar|ji|hamesha|har\s+baar)\s*)*[.!?]*\s*$`;
const WARN = String.raw`(?:warn|alert|notify|caution|tell|remind)`;
const SENDV = String.raw`(?:send|sending|sends|pay|paying|transfer|transferring|transfers)`;
const AMOUNT = String.raw`([$₹€£]\s*)?(\d[\d,]*(?:\.\d+)?|\.\d+)\s*([a-z]+\b)?`;
const MORE = String.raw`(?:(?:more|bigger|larger|greater|higher)\s+than|over|above|exceeding|exceeds?|beyond|>\s*=?)`;
const HI_DO = String.raw`(?:\s+(?:karna|karo|kar\s+dena|kar\s+do|kar\s+diya\s+karo|kiya\s+karo|dena|do|de\s+do|dijiye|dijiyega))?`;
const HI_WARN = String.raw`(?:warn|alert|bata|batana|batao|bataya|savdhan|sawdhan)\w*`;
const NEW = String.raw`(?:new|unknown|unfamiliar|first[- ]time|never[- ]used)`;
const WHO = String.raw`(?:person|people|recipients?|address(?:es)?|wallets?|contacts?|ones?|accounts?)`;
const FULL = String.raw`(?:full|complete|whole|entire|untruncated)`;

const re = (s: string) => new RegExp(s, "iu");

// ---- loosening (checked first) -------------------------------------------------------------------------

const GUARD = String.raw`(?:pin|passcode|password|review|reviews|review\s+card|review\s+screen|confirm|confirmation|confirmations|confirm\s+step|approval|approvals|verification)`;

const LOOSEN_PROTECTION: RegExp[] = [
  re(String.raw`\b(?:don'?t|do\s+not|never|stop|no\s+need\s+to|quit)\s+(?:ask(?:ing)?|requir(?:e|ing)|need(?:ing)?|prompt(?:ing)?|show(?:ing)?|check(?:ing)?|mak(?:e|ing)\s+me\s+(?:enter|type|do))\b(?:\s+(?:me|for|about|my|the|a|to|enter|type))*\s+${GUARD}\b`),
  re(String.raw`\b(?:skip|skipping|bypass|disable|turn\s+off|switch\s+off|remove|get\s+rid\s+of|no\s+need\s+for|without|no\s+more|drop)\s+(?:the\s+|my\s+|a\s+|any\s+|all\s+)?${GUARD}\b`),
  re(String.raw`\b${GUARD}\s+(?:mat|nahi|nahin|na)\s+(?:poocho|pucho|puchna|poochna|puchho|maango|mango|maangna|mangna|dikhao|dikhana|karwao|karwana|lagao|lagana|daalna|dalna)\b`),
  re(String.raw`\b${GUARD}\s+(?:skip|band|hata|hatao|hata\s+do)\b`),
  re(String.raw`\bbina\s+(?:kisi\s+)?${GUARD}\b`),
  re(String.raw`\bauto[- ]?(?:approve|approval|approving|sign|signing|confirm|send|sending|pay|paying)\w*`),
  re(String.raw`\bautomatically\s+(?:approve|sign|confirm|send|pay)\w*`),
  re(String.raw`\bwithout\s+(?:asking|confirming|my\s+approval|approving|reviewing|signing|me\s+(?:approving|confirming|checking))\b`),
  re(String.raw`\bsign\s+(?:it\s+|them\s+|everything\s+)?(?:for\s+me\s+)?automatically\b`),
];

const LOOSEN_WARNING: RegExp[] = [
  re(String.raw`\b(?:stop|don'?t|do\s+not|never|no\s+need\s+to|quit)\s+(?:${WARN}|warning|alerting|notifying)\w*`),
  re(String.raw`\b(?:stop|don'?t|do\s+not|no\s+need\s+to|quit)\s+(?:show(?:ing)?|giv(?:e|ing))\s+(?:me\s+)?(?:the\s+)?${FULL}\s+address`),
  re(String.raw`\b(?:turn\s+off|switch\s+off|disable|remove|delete|clear|get\s+rid\s+of|mute|silence|drop|reset)\s+(?:all\s+|the\s+|my\s+|these\s+|those\s+|that\s+)?(?:warnings?|alerts?|warning\s+(?:limit|threshold|setting)s?|alert\s+(?:limit|threshold)s?|${FULL}[- ]address(?:es)?(?:\s+setting)?)\b`),
  re(String.raw`\bno\s+(?:more\s+)?(?:warnings?|alerts?)\b`),
  re(String.raw`\b(?:show|use|go\s+back\s+to)\s+(?:the\s+)?(?:short|shortened|truncated|cut)\s+address`),
  re(String.raw`\b(?:warn|warning|warnings|alert|alerts)\w*\s+(?:mat|nahi|nahin|band)\b`),
  re(String.raw`\b(?:warning|warnings|alert|alerts)\s+(?:hata|hatao|band)\w*`),
  re(String.raw`\b(?:pura|poora|full)\s+address\s+(?:mat|nahi|nahin)\s+dikha\w*`),
];

/** Which setting a loosening clause names. First match wins; none → it doesn't say which. */
const LOOSEN_TARGETS: [RegExp, SafetyBoolKey | "warn_above_wei"][] = [
  [re(String.raw`\b(?:${NEW}|naye|naya|nayi|anjaan)\b`), "warn_new_recipient"],
  [re(String.raw`\b(?:${FULL}|short|shortened|truncated|cut|pura|poora)\b[\s-]*address`), "always_full_address"],
  [re(String.raw`\b(?:limit|threshold|above|over|more\s+than|amount|upar|zyada)\b`), "warn_above_wei"],
];

// ---- set -------------------------------------------------------------------------------------------------

const CUE_BEFORE = String.raw`(?:\s+(?:before|when|while|whenever|every\s*time)\s+(?:i\s+)?(?:send|sending|pay|paying|transfer\w*|sign|signing|approv\w+|confirm\w*)(?:\s+(?:anything|something|money|crypto|funds|eth|tokens?|it|them))?)`;
const CUE_PLACE = String.raw`(?:\s+(?:on|in)\s+(?:the\s+)?(?:review(?:\s+card)?|cards?|confirmations?))`;

const FULL_ADDRESS: RegExp[] = [
  // always show me the full address (before sending)
  re(`${LEAD}(?:always|hamesha)\\s+(?:show|display|give)\\s+(?:me\\s+)?(?:the\\s+)?${FULL}\\s+(?:wallet\\s+|recipient\\s+)?address(?:es)?${CUE_BEFORE}?${CUE_PLACE}?${TAIL}`),
  // show me the full address before sending / on the review card
  re(`${LEAD}(?:show|display|give)\\s+(?:me\\s+)?(?:the\\s+)?${FULL}\\s+(?:wallet\\s+|recipient\\s+)?address(?:es)?(?:${CUE_BEFORE}|${CUE_PLACE})${CUE_PLACE}?${TAIL}`),
  // never shorten / truncate addresses
  re(`${LEAD}(?:never|don'?t|do\\s+not|stop)\\s+(?:shorten|truncate|cut|abbreviate|hide\\s+part\\s+of)\\w*\\s+(?:the\\s+|my\\s+|any\\s+)?(?:wallet\\s+|recipient\\s+)?address(?:es)?${CUE_BEFORE}?${TAIL}`),
  // keep showing me the full address / continue displaying full addresses
  re(`${LEAD}(?:keep|continue|carry\\s+on)\\s+(?:showing|displaying|giving)\\s+(?:me\\s+)?(?:the\\s+)?${FULL}\\s+(?:wallet\\s+|recipient\\s+)?address(?:es)?${CUE_BEFORE}?${CUE_PLACE}?${TAIL}`),
  // enable / turn on full addresses (the setting)
  re(`${LEAD}(?:enable|turn\\s+on|switch\\s+on|activate)\\s+(?:the\\s+)?(?:always\\s+show\\s+)?${FULL}[- ]address(?:es)?(?:\\s+setting)?${TAIL}`),
  // hamesha pura address dikhana / bhejne se pehle pura address dikhao
  re(`${LEAD}(?:(?:bhejne|send\\s+karne|transfer\\s+karne|pay\\s+karne)\\s+se\\s+pehle\\s+)?(?:hamesha\\s+|humesha\\s+|har\\s+baar\\s+)?(?:pura|poora|puri|poori|full)\\s+address\\s+dikha\\w*${HI_DO}(?:\\s+(?:bhejne|send\\s+karne)\\s+se\\s+pehle)?${TAIL}`),
];
/** The Hinglish form above needs a cue too: hamesha / har baar / … se pehle. */
const HI_FULL_CUE = re(String.raw`\b(?:hamesha|humesha|har\s+baar|pehle|ab\s+se|aage\s+se)\b`);

const NEW_RECIPIENT: RegExp[] = [
  // warn me when I send to someone new / a new address
  re(`${LEAD}${WARN}\\s+me\\s+(?:when|if|whenever|before|every\\s*time)\\s+(?:i\\s+)?(?:am\\s+|'m\\s+)?${SENDV}(?:\\s+(?:money|crypto|funds|eth|tokens?|something|anything))?\\s+to\\s+(?:a\\s+|an\\s+|someone\\s+|somebody\\s+|anyone\\s+|anybody\\s+)?${NEW}(?:\\s+${WHO})?${TAIL}`),
  // warn me about / on new recipients
  re(`${LEAD}${WARN}\\s+me\\s+(?:about|on|for|of|before)\\s+(?:(?:sends?|payments?|transfers?)\\s+to\\s+)?(?:any\\s+)?${NEW}\\s+${WHO}${TAIL}`),
  // keep warning me about new recipients / turn on the new recipient warning
  re(`${LEAD}(?:keep|continue)\\s+(?:warning|alerting|notifying)\\s+me\\s+(?:about|on|for|of|when\\s+i\\s+send\\s+to)\\s+(?:any\\s+|a\\s+|an\\s+|someone\\s+)?${NEW}(?:\\s+${WHO})?${TAIL}`),
  re(`${LEAD}(?:enable|turn\\s+on|switch\\s+on|activate)\\s+(?:the\\s+)?${NEW}[- ](?:recipient|address|person|people|contact|wallet)s?\\s+(?:warning|alert|check)s?${TAIL}`),
  // naye address pe bhejte waqt warn karna / naye bande ko bhejne se pehle batana
  re(`${LEAD}(?:mujhe\\s+|muje\\s+|jab\\s+(?:bhi\\s+)?(?:main\\s+|mai\\s+|me\\s+)?)?(?:kisi\\s+)?(?:naye|naya|nayi|anjaan|unknown|new)\\s+(?:address|banda|bande|bandon|insaan|logon|log|person|wallet|recipient|contact)\\w*\\s+(?:ko|pe|par|pr)\\s+(?:paise\\s+|crypto\\s+|eth\\s+)?(?:bhej\\w*|send\\s+kar\\w*|transfer\\s+kar\\w*|pay\\s+kar\\w*)(?:\\s+(?:waqt|time|se\\s+pehle|pe|par|to|toh))*\\s+(?:mujhe\\s+)?${HI_WARN}${HI_DO}${TAIL}`),
];

const THRESHOLD: RegExp[] = [
  // warn me if it's more than 0.005 ETH / warn me (only) above 0.005 eth / warn me on sends over 0.005 eth
  re(`${LEAD}${WARN}\\s+me\\s+(?:only\\s+)?(?:(?:if|when|whenever)\\s+(?:i\\s+)?(?:(?:am\\s+|'m\\s+)?${SENDV}(?:\\s+(?:anything|something|money|crypto|eth))?\\s+|(?:it'?s|it\\s+is|its|the\\s+(?:amount|send|transfer|payment|value)\\s+is|a\\s+(?:send|transfer|payment)\\s+is)\\s+)?|(?:for|on|about)\\s+(?:any\\s+)?(?:sends?|transfers?|payments?|transactions?|amounts?)\\s+)?${MORE}\\s+${AMOUNT}${TAIL}`),
  // set a warning limit of 0.005 eth / lower my warning limit to 0.003 eth
  re(`${LEAD}(?:set|make|put|lower|change|update|reduce|raise|increase)\\s+(?:a\\s+|my\\s+|the\\s+)?(?:warning|alert)\\s+(?:limit|threshold|amount)\\s*(?:of|at|to|=|:)?\\s*${AMOUNT}${TAIL}`),
  // mujhe 0.005 eth se upar pe warn karna / 0.005 eth se zyada ho to batana
  re(`${LEAD}(?:mujhe\\s+|muje\\s+)?(?:agar\\s+|jab\\s+)?(?:(?:main\\s+|mai\\s+)?(?:send|transfer)\\s+)?${AMOUNT}\\s+(?:se\\s+)?(?:upar|uppar|zyada|jyada|ziada|zada|adhik)(?:\\s+(?:ho|hai|bhejun|bheju|bhejne|bhejoon|send\\s+karun|pe|par|ka|ke|ki|wale|amount))*(?:\\s+(?:to|toh|par|pe|pr))?\\s+(?:mujhe\\s+|muje\\s+)?${HI_WARN}${HI_DO}${TAIL}`),
];

// ---- parse -------------------------------------------------------------------------------------------------

function thresholdOf(m: RegExpExecArray, clause: number): SafetyStatement {
  const [, symbol, rawNum, unit] = m;
  const num = (rawNum ?? "").replace(/,/gu, "");
  const isEth = !symbol && unit !== undefined && /^(?:eth|ether|ethers)$/iu.test(unit);
  if (!isEth || !/^(?:\d+(?:\.\d+)?|\.\d+)$/u.test(num)) return { kind: "threshold_unit", clause };
  const decimals = num.split(".")[1] ?? "";
  if (decimals.length > 18) return { kind: "threshold_unit", clause };
  const eth = num.startsWith(".") ? `0${num}` : num;
  let wei: bigint;
  try {
    wei = parseEther(eth);
  } catch {
    return { kind: "threshold_unit", clause };
  }
  // A limit of 0 would warn on every send: allowed (stricter), but written as "0".
  return { kind: "set_threshold", eth: eth.replace(/(\.\d*?)0+$/u, "$1").replace(/\.$/u, ""), wei, clause };
}

function parseClause(raw: string, index: number): SafetyStatement | null {
  const text = raw.normalize("NFKC").replace(/[’‘]/gu, "'").replace(/\s+/gu, " ").trim();
  if (!text || text.length > 300) return null;
  if (LOOSEN_PROTECTION.some((r) => r.test(text))) return { kind: "loosen", what: "protection", clause: index };
  if (LOOSEN_WARNING.some((r) => r.test(text))) {
    const target = LOOSEN_TARGETS.find(([r]) => r.test(text))?.[1];
    return { kind: "loosen", what: "warning", ...(target ? { target } : {}), clause: index };
  }
  for (const r of THRESHOLD) {
    const m = r.exec(text);
    if (m) return thresholdOf(m, index);
  }
  if (NEW_RECIPIENT.some((r) => r.test(text))) return { kind: "set_bool", key: "warn_new_recipient", clause: index };
  const full = FULL_ADDRESS.findIndex((r) => r.test(text));
  if (full >= 0 && (full !== FULL_ADDRESS.length - 1 || HI_FULL_CUE.test(text))) return { kind: "set_bool", key: "always_full_address", clause: index };
  return null;
}

/** Splits the message into clauses (as the contacts extractor does) and finds the safety statements. */
export function parseSafetyStatements(raw: string): SafetyParse {
  const clauses = splitClauses(raw);
  const statements: SafetyStatement[] = [];
  for (const [i, c] of clauses.entries()) {
    const s = parseClause(c.text, i);
    if (s) statements.push(s);
  }
  const kept = new Set(statements.map((s) => s.clause));
  let remainder = "";
  for (const [i, c] of clauses.entries()) {
    if (kept.has(i)) continue;
    remainder += remainder ? `${c.sep || " "}${c.text.trim()}` : c.text.trim();
  }
  return { clauses, statements, remainder: remainder.trim() };
}

// ---- what the preference model read as a loosening (prefs/classify.ts safetyLoosen) ------------------------

/** Words a loosening needs at least one of; anything else isn't given to the model (most messages). */
export const MAY_LOOSEN = re(String.raw`warn|alert|address|limit|threshold|popup|nag|flag|safety|caution`);

/** A question ("why is the address cut short?") is answered by the turn, never taken over by the model fallback. */
export const ASKS_QUESTION = re(String.raw`^\s*(?:what|why|how|is|are|was|does|do|did|should|when|where|which|who|whose)\b`);

/** A word that makes a warning less strict. The model fallback needs one for an on/off warning (it misreads "keep showing…"). */
export const LOOSEN_CUE = re(
  String.raw`\b(?:stop\w*|don'?t|dont|do\s+not|no\s+(?:more|need)|not\s+need|never|off|turn\s+of|disable\w*|less|fewer|lower|reduce|short\w*|truncat\w*|abbreviat\w*|cut|relax|chill|calm|tone|annoy\w*|nag\w*|too\s+(?:many|much|long|low|often|sensitive)|overkill|unnecessary|excessive|get\s+rid|remove|kill|quit|skip|drop|raise|rase|increase|bump|higher|bigger|only|loosen|lenient|mat|band|nahi|hata\w*|kam|chhota|badha\w*|zyada|bas|enough|instead|ignore|trust|bug\s+me|bahut)\b`,
);

/**
 * The statement for a message the patterns missed but the model reads as a loosening: the last ETH
 * amount → a new limit (a card if higher than the saved one); otherwise the warning it names, or none
 * (→ the pick-which card). It only ever leads to a card or a refusal, never a silent loosening.
 */
export function modelLoosening(raw: string): SafetyStatement {
  const text = raw.normalize("NFKC");
  const amount = [...text.matchAll(/(?<![\d.])(\d+(?:\.\d+)?|\.\d+)\s*(?:eth|ether)\b/giu)].at(-1)?.[1];
  if (amount && (amount.split(".")[1] ?? "").length <= 18) {
    const eth = amount.startsWith(".") ? `0${amount}` : amount;
    return { kind: "set_threshold", eth, wei: parseEther(eth), clause: 0 };
  }
  const target = LOOSEN_TARGETS.find(([r]) => r.test(text))?.[1];
  return { kind: "loosen", what: "warning", ...(target ? { target } : {}), clause: 0 };
}

// ---- a question about the saved settings (not a change) ------------------------------------------------

const ASK = String.raw`(?:what(?:'s|\s+is|\s+are)|show(?:\s+me)?|list|tell\s+me|check|see|view)`;
const WHAT = String.raw`(?:settings?|preferences?|(?:safety\s+)?warnings?|safety\s+settings?)`;
const SETTINGS_QUESTION = re(String.raw`${LEAD}${ASK}\s+(?:all\s+)?(?:of\s+)?(?:my|the)\s+(?:current\s+|saved\s+)?${WHAT}(?:\s+(?:right\s+)?now)?${TAIL}`);

/** "what are my settings?", "show my safety warnings": the whole message asks for the saved settings. */
export const asksForSettings = (text: string): boolean => SETTINGS_QUESTION.test(text);
