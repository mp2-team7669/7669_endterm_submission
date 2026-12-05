// @pipeline contacts
/**
 * Contacts the rules missed (goal contact-approval, piece 4): the pure parts of the second detector.
 * Pure: no I/O, no model. The background job (background.ts) adds the two models around it:
 *
 *   1. the message holds exactly one full 0x address (none, or several, e.g. pasted text → nothing);
 *   2. its clause (prefs/contacts.ts splitClauses) is checked alone; the rest of the message stays a
 *      request ("Tanvi's wallet is 0x…, send her 0.01" → a card for Tanvi, and the turn on "send her 0.01");
 *   3. intent veto: the intent model is confident the clause is something else (a send, a scam check,
 *      an address lookup…) → not a contact;
 *   4. the preference SVM accepts the clause as a contact statement;
 *   5. change words, or a retrained model's `contact_change` → the fixed "use the Address book" line;
 *   6. a name from loose patterns, or none (the card then asks for one).
 * Whatever comes out still goes through every rule of contacts/fromChat.ts and the user's Save.
 */
import type { IntentResult } from "../../schemas/intent";
import { cleanName, joinClauses, splitClauses } from "./contacts";

/** Intents that mean "not a contact statement" when the model is this sure of them. */
export const VETO_INTENTS: ReadonlySet<string> = new Set([
  "send_crypto",
  "check_security_risk",
  "get_wallet_address",
  "check_balance",
  "get_price",
  "transaction_status",
  "create_schedule",
]);
export const VETO_MIN_CONFIDENCE = 0.85;

const ADDRESS = String.raw`(?<![0-9a-zA-Z])0x[0-9a-fA-F]{40}(?![0-9a-zA-Z])`;
const EVERY_ADDRESS = new RegExp(ADDRESS, "gu");
const ONE_ADDRESS = new RegExp(ADDRESS, "u");

/** Words that say the user is changing a contact, not adding one (today's model has one `contact` label). */
const CHANGE_WORDS =
  /\b(?:new (?:address|wallet)|the new one|old (?:address|wallet|one)|older one|stop using|lost access|compromised|twice|duplicate|chang(?:e|ed|es|ing)|moved?|switched|update[ds]?|replace[ds]?|fix(?:ed)?|wrong|mistyped|typo|rename[ds]?|delete[ds]?|remove[ds]?|forget|correct one)\b/iu;

export interface SvmClause {
  /** The clause holding the address, as the user wrote it. */
  clause: string;
  /** The address as written. */
  address: string;
  /** The rest of the message in the user's own words ("" when the clause is the whole message). */
  remainder: string;
}

/** The clause holding the message's only full address, or null when there is no such address or more than one. */
export function svmContactClause(text: string): SvmClause | null {
  const found = new Set([...text.matchAll(EVERY_ADDRESS)].map((m) => m[0].toLowerCase()));
  if (found.size !== 1) return null;
  const clauses = splitClauses(text);
  const index = clauses.findIndex((c) => ONE_ADDRESS.test(c.text));
  const match = index < 0 ? null : ONE_ADDRESS.exec(clauses[index]!.text);
  if (!match) return null;
  return { clause: clauses[index]!.text.trim(), address: match[0], remainder: joinClauses(clauses, new Set([index])) };
}

/** True when the intent model is confident the clause is not a contact statement. */
export function vetoed(result: IntentResult): boolean {
  if (result.tasks.length !== 1) return false;
  const t = result.tasks[0]!;
  return VETO_INTENTS.has(t.intent) && t.confidence >= VETO_MIN_CONFIDENCE;
}

/** True when the text talks about changing a contact. Checked on the whole message, not only the address's clause. */
export const isChangeClause = (text: string): boolean => CHANGE_WORDS.test(text);

/** Leading words that are never part of a name ("hey Mittens, bro Tanvi's wallet…" → "Tanvi"). */
const FILLER = new Set(["hey", "hi", "hello", "bro", "yaar", "bhai", "so", "ok", "okay", "please", "pls", "plz", "mittens", "and", "also", "then", "my", "our", "the", "this", "that", "is", "it's", "its", "here's", "heres", "here", "save", "add", "remember", "store", "put", "later", "now", "today"]);

const N = String.raw`(?<![\p{L}\p{N}\p{M}'’])([\p{L}\p{N}][\p{L}\p{N}\p{M} ._-]{0,40}?)`;
const POSS = String.raw`(?:'s|’s|s')`;
/** Patterns on the clause with its address replaced by "\u0000" (so a name can't swallow it). */
const NAME_PATTERNS: RegExp[] = [
  new RegExp(`${N}${POSS}\\s+(?:wallet|address|account)(?:\\s+address)?\\s*(?:is|:|=|-)?\\s*\\u0000`, "iu"), // Tanvi's wallet is 0x…
  new RegExp(`${N}\\s+(?:uses|has|is at|=|:)\\s*\\u0000`, "iu"), // Tanvi uses 0x… / kabir = 0x…
  new RegExp(`\\u0000.*?\\b(?:as|for|named|called|under the name|under)\\s+${N}\\s*[.!?]*$`, "iu"), // 0x… as Kabir, … under Maya
  new RegExp(`${N}\\s+ka\\s+(?:wallet|address|account)\\s*(?:hai\\s*)?\\u0000`, "iu"), // kabir ka address 0x…
];

/** Patterns anywhere in the message, for a name given in another sentence ("…it's 0x…. Can you save it as Ravi?"). */
const MESSAGE_NAME_PATTERNS: RegExp[] = [
  new RegExp(`\\b(?:save|store|add|keep|put)\\s+(?:it|this|that|them|the address)(?:\\s+in my (?:address book|contacts))?\\s+(?:as|under)\\s+${N}\\s*(?:[.!?,;]|$)`, "iu"),
  new RegExp(`\\bthe name is\\s+${N}\\s*(?:[.!?,;]|$)`, "iu"),
  new RegExp(`\\bnew contact[:,]?\\s+${N}\\s*(?:[.!?,;]|$)`, "iu"),
  new RegExp(`\\b(?:called|named)\\s+${N}\\s*(?:[.!?,;]|$)`, "iu"),
  new RegExp(`\\b[Mm]y\\s+(?:friend|buddy|daughter|son|wife|husband|girlfriend|gf|boyfriend|bf|brother|sister|cousin|nephew|niece|colleague|partner)\\s+([A-Z][\\p{L}\\p{N}_-]{1,24})\\b`, "u"),
];

/** A name for the card: from the address's clause, else from the whole message, else "" (the user types one). */
export function looseName(clause: string, address: string, message = clause): string {
  const tries: [RegExp, string][] = [
    ...NAME_PATTERNS.map((re): [RegExp, string] => [re, clause.replace(address, "\u0000")]),
    ...MESSAGE_NAME_PATTERNS.map((re): [RegExp, string] => [re, message.replace(address, "\u0000")]),
  ];
  for (const [re, text] of tries) {
    const m = re.exec(text);
    if (!m?.[1]) continue;
    const words = m[1].trim().split(/\s+/u);
    while (words.length && FILLER.has(words[0]!.toLowerCase())) words.shift();
    const name = cleanName(words.join(" "));
    if (name) return name;
  }
  return "";
}

/** Words that say nothing about a contact: with only these next to the address, it isn't a contact statement. */
const BARE = new Set(["to", "for", "at", "the", "a", "an", "this", "that", "is", "it", "its", "it's", "here", "here's", "address", "wallet", "ok", "okay", "please", "pls", "send", "pay", "use", "and", "also", "so"]);
/** The user talking about their own address ("0x… is my wallet"): not a contact. */
const SELF = /\b(?:my|our)\s+(?:own\s+)?(?:wallet|address|account)\b|\bmine\b|\bmy\s+(?:other|second|main|old|new)\s+(?:wallet|account)\b/iu;

/**
 * True when the clause can't be a contact statement without a name: only the address and words that
 * say nothing ("to 0x…", a bare "0x…"), or the user's own address ("0x… is my wallet").
 */
export function notAContact(clause: string, address: string): boolean {
  const rest = clause.replace(address, " ").toLowerCase().split(/[^\p{L}\p{N}'’]+/u).filter(Boolean);
  return rest.every((w) => BARE.has(w)) || SELF.test(clause);
}
