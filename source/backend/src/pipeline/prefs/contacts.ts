/**
 * Contacts from chat: the rule-based extractor (docs/tasks/app-wiring-and-memory.md §4.1). No Python
 * twin, so no parity requirement. Pure: it reads the user's own message and nothing else, and does
 * no I/O. The rules that decide whether a statement is saved are in contacts/fromChat.ts.
 *
 * Only ADD statements are recognised, and only when a whole clause has one of these shapes:
 *   - "save / add / store NAME as / with ADDRESS"   (also "save ADDRESS as NAME")
 *   - "NAME's address is ADDRESS"
 *   - "ADDRESS is NAME" / "ADDRESS belongs to NAME"
 *   - "call ADDRESS NAME"
 *   - "NAME ka address ADDRESS hai"
 * Change / delete / rename statements are recognised only so they get the fixed "use the Address
 * book" reply (DECISION(contact-edit-from-chat)); nothing is ever changed from chat.
 *
 * The patterns are deliberately strict: a clause that doesn't match one outright is not a contact
 * clause and goes to the pipeline as usual. A question ("0x… is Rahul?") never matches.
 */

/** A clause of the message, with where it sits in the raw text. */
export interface Clause {
  text: string;
  start: number;
  end: number;
  /** The separator before this clause in the raw text ("" for the first). */
  sep: string;
}

export type AddressProblem = "truncated" | "ens" | "bad_length";

export type ContactStatement =
  | { kind: "add"; name: string; address: string; clause: number }
  /** An add statement whose address can't be saved (cut short, an ENS name, wrong length). */
  | { kind: "add_invalid"; name: string; problem: AddressProblem; clause: number }
  /** An add statement whose name isn't allowed (address-like, ENS-like, a token, a pronoun…). */
  | { kind: "bad_name"; clause: number }
  | { kind: "edit"; clause: number };

export interface ContactParse {
  clauses: Clause[];
  statements: ContactStatement[];
  /** Indexes of the clauses that are contact statements. */
  contactClauses: number[];
  /** The rest of the message, the user's own text with the contact clauses removed ("" if none). */
  remainder: string;
}

// ---- clauses -------------------------------------------------------------------------------------

/**
 * Separators between clauses: ";" and "," and the words and / then / also / aur / phir. An address
 * or name never contains these, and a clause that is cut wrongly just doesn't match a pattern.
 */
const SEPARATOR = /\s*(?:[;,]|\.(?=\s)|\b(?:and(?:\s+then)?|then|also|aur|phir)\b)\s*/giu;

export function splitClauses(raw: string): Clause[] {
  const out: Clause[] = [];
  let last = 0;
  /** Separators seen since the last clause. */
  let pending = "";
  const push = (end: number) => {
    const text = raw.slice(last, end);
    if (!text.trim()) return false;
    out.push({ text, start: last, end, sep: out.length ? pending : "" });
    return true;
  };
  for (const m of raw.matchAll(SEPARATOR)) {
    pending = push(m.index) ? m[0] : pending + m[0];
    last = m.index + m[0].length;
  }
  push(raw.length);
  return out;
}

// ---- patterns -------------------------------------------------------------------------------------

const NAME = String.raw`([\p{L}\p{N}][\p{L}\p{N}\p{M} ._-]{0,63}?)`;
/** Anything address-shaped, so a bad one gets a reason instead of being ignored. */
const ADDR = String.raw`(0x[0-9a-fA-F]+(?:(?:…|\.{2,3})[0-9a-fA-F]+)?|[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*\.eth)`;
/**
 * A polite or question opener before the request: "can you", "could you please", "please can you",
 * "hey mittens", "i want to", "i'd like to", "help me", "bhai". Only the opener is new: the name and
 * address rules are unchanged.
 */
const OPENER = String.raw`(?:(?:hey\s+)?mittens[,!]?\s+)?(?:(?:please\s+)?(?:can|could|would|will)\s+you\s+|i\s+want\s+to\s+|i['’]?d\s+like\s+to\s+|help\s+me\s+(?:to\s+)?|bhai\s+)?`;
const LEAD = String.raw`^\s*${OPENER}(?:(?:please|pls|plz|kindly)\s+)?`;
const TAIL = String.raw`\s*(?:(?:please|pls|plz|thanks|thank you)\s*)?[.!]*\s*$`;
/** A request ("can you save … ?") may end with "?"; a statement can't ("0x… is Rahul?" is a question). */
const REQUEST_TAIL = String.raw`\s*(?:(?:please|pls|plz|thanks|thank you)\s*)?[.!?]*\s*$`;
const POSS = String.raw`(?:'s|’s|s'|’)`;
const BOOK = String.raw`(?:\s+(?:to|in|into)\s+(?:my\s+)?(?:contacts?|address\s*book))?`;
const CONTACT_WORD = String.raw`(?:(?:as\s+)?(?:a\s+)?(?:new\s+)?contact\s+)?`;

interface AddPattern {
  re: RegExp;
  /** Which capture is the name and which the address. */
  name: number;
  addr: number;
  /** A request (save / add / store / call): it may be asked as a question ("can you save … ?"). */
  request?: true;
}

const ADD_PATTERNS: AddPattern[] = [
  // save NAME as/with ADDRESS
  { re: new RegExp(`${LEAD}(?:save|add|store)\\s+${CONTACT_WORD}${NAME}\\s+(?:as|with|at|=|:)\\s*(?:(?:the\\s+)?(?:wallet\\s+)?address\\s+)?${ADDR}${BOOK}${REQUEST_TAIL}`, "iu"), name: 1, addr: 2, request: true },
  // save ADDRESS as NAME
  { re: new RegExp(`${LEAD}(?:save|add|store)\\s+(?:(?:the|this|that)\\s+)?(?:address\\s+)?${ADDR}\\s+as\\s+${NAME}${BOOK}${REQUEST_TAIL}`, "iu"), name: 2, addr: 1, request: true },
  // save [a/new] contact NAME ADDRESS | save NAME ADDRESS
  { re: new RegExp(`${LEAD}(?:save|add|store)\\s+${CONTACT_WORD}${NAME}\\s+${ADDR}${BOOK}${REQUEST_TAIL}`, "iu"), name: 1, addr: 2, request: true },
  // NAME's address is ADDRESS
  { re: new RegExp(`${LEAD}${NAME}${POSS}\\s+(?:wallet\\s+)?address\\s+is\\s+${ADDR}${TAIL}`, "iu"), name: 1, addr: 2 },
  // ADDRESS is NAME / belongs to NAME
  { re: new RegExp(`${LEAD}${ADDR}\\s+(?:is|belongs\\s+to)\\s+${NAME}(?:${POSS}(?:\\s+(?:wallet|address))?)?${TAIL}`, "iu"), name: 2, addr: 1 },
  // call ADDRESS NAME
  { re: new RegExp(`${LEAD}call\\s+${ADDR}\\s+${NAME}${REQUEST_TAIL}`, "iu"), name: 2, addr: 1, request: true },
  // NAME ka address ADDRESS hai
  { re: new RegExp(`${LEAD}${NAME}\\s+ka\\s+(?:wallet\\s+)?address\\s+(?:hai\\s+)?${ADDR}(?:\\s+hai)?${TAIL}`, "iu"), name: 1, addr: 2 },
];

const EDIT_PATTERNS: RegExp[] = [
  new RegExp(`${LEAD}(?:change|update|edit|fix|replace)\\s+${NAME}${POSS}\\s+(?:wallet\\s+)?address\\b`, "iu"),
  new RegExp(`${LEAD}(?:change|update|edit|fix|replace)\\s+(?:the\\s+)?(?:wallet\\s+)?address\\s+(?:of|for)\\s+${NAME}\\b`, "iu"),
  new RegExp(`${LEAD}rename\\s+(?:(?:the\\s+)?contact\\s+)?${NAME}\\s+(?:to|as)\\s+`, "iu"),
  new RegExp(`${LEAD}(?:delete|remove|forget)\\s+(?:(?:the\\s+)?contact\\s+)?${NAME}\\s+(?:from\\s+(?:my\\s+)?(?:contacts?|address\\s*book))${TAIL}`, "iu"),
  new RegExp(`${LEAD}(?:delete|remove)\\s+(?:the\\s+)?contact\\s+${NAME}${TAIL}`, "iu"),
  new RegExp(`${LEAD}${NAME}\\s+ka\\s+address\\s+(?:change|update|delete|hata(?:o|do)?)\\b`, "iu"),
];

// ---- names and addresses ---------------------------------------------------------------------------

/** Words that are never a contact's name: pronouns, articles, and words a question would use. */
export const NOT_A_NAME: ReadonlySet<string> = new Set([
  "a", "an", "the", "my", "your", "our", "his", "her", "their", "this", "that", "it", "its", "me", "myself", "mine",
  "him", "them", "she", "he", "they", "we", "us", "you", "i", "someone", "somebody", "anyone", "nobody", "who",
  "what", "which", "safe", "valid", "invalid", "correct", "right", "wrong", "fine", "ok", "okay", "scam", "fake",
  "real", "legit", "contract", "wallet", "address", "account", "contact", "new", "same", "usko", "use", "unko",
  "isko", "uske", "inko", "mera", "meri", "mere", "tera", "teri", "not", "no", "yes",
]);

/**
 * A name as the user wrote it, trimmed and NFKC-normalised, or null when it can't be a contact name:
 * 1–64 characters of letters, digits, space and . - _; not address-like, ENS-like or a pronoun/
 * question word. Token symbols are checked by the caller (it has the verified list).
 */
export function cleanName(raw: string): string | null {
  const name = raw.normalize("NFKC").replace(/\s+/gu, " ").trim();
  if (name.length < 1 || name.length > 64) return null;
  if (!/^[\p{L}\p{N}][\p{L}\p{N}\p{M} ._-]*$/u.test(name)) return null;
  if (/^0x[0-9a-f]*/iu.test(name) || /\b0x[0-9a-f]{6,}/iu.test(name)) return null;
  if (/^[^\s]+\.[a-z]{2,}$/iu.test(name) || /\.eth\b/iu.test(name)) return null;
  const words = name.toLowerCase().split(" ");
  if (words.every((w) => NOT_A_NAME.has(w)) || NOT_A_NAME.has(words[0]!)) return null;
  return name;
}

/** A full 0x + 40 hex address, or why it can't be saved. Checksums are checked by the caller. */
export function addressShape(raw: string): { ok: true; address: string } | { ok: false; problem: AddressProblem } {
  if (/\.eth$/iu.test(raw)) return { ok: false, problem: "ens" };
  if (/…|\.\./u.test(raw)) return { ok: false, problem: "truncated" };
  if (/^0x[0-9a-fA-F]{40}$/u.test(raw)) return { ok: true, address: raw };
  return { ok: false, problem: raw.length < 42 ? "truncated" : "bad_length" };
}

// ---- the parse --------------------------------------------------------------------------------------

function parseClause(text: string, index: number): ContactStatement | null {
  // A question is never a statement ("0x… is Rahul?") or an edit; a request may be asked as one.
  const question = /\?\s*$/u.test(text);
  for (const p of ADD_PATTERNS) {
    if (question && !p.request) continue;
    const m = p.re.exec(text);
    if (!m) continue;
    const rawName = (m[p.name] ?? "").trim();
    // "0x… is a contract", "0x… is my wallet": a statement about the address, not a contact.
    if (NOT_A_NAME.has(rawName.toLowerCase().split(/\s+/u)[0] ?? "")) return null;
    const name = cleanName(rawName);
    if (!name) return { kind: "bad_name", clause: index };
    const shape = addressShape(m[p.addr] ?? "");
    return shape.ok ? { kind: "add", name, address: shape.address, clause: index } : { kind: "add_invalid", name, problem: shape.problem, clause: index };
  }
  if (question) return null;
  for (const re of EDIT_PATTERNS) {
    const m = re.exec(text);
    if (m && cleanName(m[1] ?? "")) return { kind: "edit", clause: index };
  }
  return null;
}

/** Splits the message into clauses and finds the contact statements among them. */
export function parseContactStatements(raw: string): ContactParse {
  const clauses = splitClauses(raw);
  const statements: ContactStatement[] = [];
  for (const [i, c] of clauses.entries()) {
    const s = parseClause(c.text, i);
    if (s) statements.push(s);
  }
  const contactClauses = statements.map((s) => s.clause);
  return { clauses, statements, contactClauses, remainder: joinClauses(clauses, new Set(contactClauses)) };
}

/** The message without the clauses at `skip`, in the user's own words and separators. */
export function joinClauses(clauses: readonly Clause[], skip: ReadonlySet<number>): string {
  let remainder = "";
  for (const [i, c] of clauses.entries()) {
    if (skip.has(i)) continue;
    // The user's own separator before the clause, unless it would start the remainder.
    remainder += remainder ? `${c.sep || " "}${c.text.trim()}` : c.text.trim();
  }
  return remainder.trim();
}
