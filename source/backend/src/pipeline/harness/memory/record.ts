/**
 * What a turn adds to session memory (docs/tasks/app-wiring-and-memory.md §5.2). Pure: the app agent
 * stores the result through Platform.sessionMemory.
 *
 * Only the user's own message is read: never tool output, web results, model text or context.
 * Nothing is recorded for a blocked or failed turn, a sensitive message (or one holding a secret) or
 * a meta request. Amounts are never recorded (§2.2: an amount always comes from the current message).
 *
 * People are found by:
 *   - the recipient_name / spender_name slots (not reference words like "him"),
 *   - the slot filler's own name rules ("to X", "X ko"), run even when the intent isn't a send,
 *   - "for X" and possessives ("Bob's ENS"),
 *   - capitalised words that aren't vocabulary, tokens or common words ("Alice and Bob owe me"),
 *   - a message that is only a name ("Alice").
 * A wrong guess is harmless: a remembered name only ever becomes a recipient_name, which must still
 * resolve through the address book or an address the user linked in this chat.
 */
import { getAddress, isAddress } from "viem";
import { nameKey } from "../../../contacts/nameKey";
import type { SessionMentionInput } from "../../../platform/types";
import type { IntentResult } from "../../../schemas/intent";
import { normalise, type Entity } from "../../intent/normalise";
import { RULES } from "../../intent/normalise/rules";
import { cleanName, NOT_A_NAME } from "../../prefs/contacts";
import { fillSlots, PieceView } from "../../slots";
import { verifiedToken } from "../prechecks/facts";
import type { Resolution } from "./resolve";
import { isReferenceName } from "./words";

/** Common words that start a sentence or show up capitalised; never taken as a name on their own. */
const COMMON = new Set(
  (
    "a about above after again all also am an and any are as ask at be because been before being below between both but by can could did do does doing down each else ever few for from get give go had has have having hello help hey hi how i if in into is it its just let like may me more most much my need no nor not now of off ok okay on once only or other our out over own pay please pls same send set should show so some such tell than thank thanks that the their then there these they this those through to too transfer under until up very want was we were what when where which while who whom why will with would yes yet you your yours " +
    "balance price gas fee fees wallet account address token tokens coin coins network swap check buy sell today tomorrow yesterday morning evening night week month year monday tuesday wednesday thursday friday saturday sunday january february march april may june july august september october november december " +
    "bhai bhejo bhej kya hai haan nahi mera meri mere tum aap kar karo kitna paisa paise " +
    "ens nft nfts dex defi dapp rpc api kyc otp pin usd inr eur gwei wei"
  ).split(" "),
);

function knownWord(w: string): boolean {
  const l = w.toLowerCase();
  return (
    COMMON.has(l) ||
    NOT_A_NAME.has(l) ||
    isReferenceName(l) ||
    RULES.domainVocabSet.has(l) ||
    RULES.protectedWords.has(l) ||
    RULES.slang.has(l) ||
    RULES.fiatWords.has(l) ||
    verifiedToken(w) !== null
  );
}

function acceptName(raw: string): string | null {
  const name = cleanName(raw);
  if (!name || isReferenceName(name) || verifiedToken(name) !== null) return null;
  const words = name.split(" ");
  if (words.some(knownWord)) return null;
  // Short ALL-CAPS words are acronyms or tickers ("ENS", "NFT"), and one letter is never a name
  if (words.some((w) => w.length < 2 || (w.length <= 5 && w === w.toUpperCase() && /\p{Lu}/u.test(w)))) return null;
  return name;
}

const WORD = /[\p{L}][\p{L}\p{M}'’-]*/gu;

/** The message with entity spans (addresses, ENS names, hashes, amounts) blanked: never read for names. */
function plain(raw: string, entities: readonly Entity[]): string {
  let out = raw;
  for (const e of entities) out = out.slice(0, e.start) + " ".repeat(e.end - e.start) + out.slice(e.end);
  return out;
}

/** People the user named in this message, in order, each once (by nameKey). */
export function peopleIn(raw: string, result: IntentResult | null, entities: readonly Entity[]): string[] {
  const found: string[] = [];
  const add = (v: string | undefined | null) => {
    const n = v ? acceptName(v) : null;
    if (n && !found.some((f) => nameKey(f) === nameKey(n))) found.push(n);
  };
  for (const t of result?.tasks ?? []) {
    for (const slot of ["recipient_name", "spender_name"]) {
      const s = t.slots[slot];
      if (s && s.source !== "session") add(s.value);
    }
  }
  // The slot filler's name rules ("to X", "X ko"), whatever the intent was.
  try {
    const fill = fillSlots("send_crypto", new PieceView(raw, [0, raw.length], [...entities]));
    add(fill.slots.recipient_name?.value);
    for (const c of fill.conflicts) if (c.slot === "recipient_name") for (const v of c.candidates) add(v.value);
  } catch {
    // a message the view can't read: the other rules still run
  }
  for (const m of plain(raw, entities).matchAll(/(?<![\p{L}\p{N}_])for\s+(\p{Lu}[\p{L}\p{M}-]*)/gu)) add(m[1]);
  for (const m of plain(raw, entities).matchAll(/(?<![\p{L}\p{N}_])([\p{L}][\p{L}\p{M}-]*)(?:'s|’s)(?![\p{L}])/gu)) add(m[1]);
  for (const m of plain(raw, entities).matchAll(WORD)) {
    const w = m[0].replace(/['’]s$/u, "");
    if (/^\p{Lu}/u.test(w) && !knownWord(w)) add(w);
  }
  const words = raw.trim().split(/\s+/u);
  if (words.length <= 2 && !entities.length) add(raw.trim().replace(/[.!?]+$/u, ""));
  return found;
}

export interface TurnRecord {
  /** Persons first, so addresses can link to them. */
  people: string[];
  addresses: { kind: "address" | "ens"; value: string }[];
  tokens: string[];
  intents: string[];
}

export interface RecordInput {
  text: string;
  /** The (resolved) classification of `text`; null when it wasn't classified. */
  result: IntentResult | null;
  outcome: string;
  isMeta: boolean;
}

/** What this message adds, or null when nothing may be recorded for it. */
export function turnRecord(input: RecordInput): TurnRecord | null {
  const { result } = input;
  if (input.outcome === "blocked" || input.outcome === "error" || input.isMeta) return null;
  if (result && (result.status === "sensitive" || result.input_flags.includes("contains_secret") || result.tasks.some((t) => t.status === "sensitive"))) return null;
  let entities: Entity[] = [];
  try {
    entities = normalise(input.text).entities;
  } catch {
    entities = [];
  }
  const addresses: TurnRecord["addresses"] = [];
  const tokens: string[] = [];
  for (const e of entities) {
    const v = input.text.slice(e.start, e.end).trim();
    if (e.type === "ADDR" && isAddress(v, { strict: false }) && !addresses.some((a) => a.value.toLowerCase() === v.toLowerCase())) addresses.push({ kind: "address", value: getAddress(v) });
    else if (e.type === "ENS" && /\.eth$/iu.test(v) && v.length <= 128 && !addresses.some((a) => a.value.toLowerCase() === v.toLowerCase())) addresses.push({ kind: "ens", value: v.toLowerCase() });
    else if (e.type === "TOKEN") {
      const t = verifiedToken(v);
      if (t && !tokens.includes(t.symbol)) tokens.push(t.symbol);
    }
  }
  return { people: peopleIn(input.text, result, entities), addresses, tokens, intents: result ? [...new Set(result.tasks.map((t) => t.intent))] : [] };
}

/**
 * The person an address in this message belongs to, for the link: a person this message resolved
 * (a reference, or a label on a typed address), else the one person it named in a send.
 */
export function linkTarget(rec: TurnRecord, resolutions: readonly Resolution[], newPersonSeqs: ReadonlyMap<string, number>): number | null {
  if (rec.addresses.length !== 1) return null;
  const resolved = resolutions.find((r) => r.kind === "person" && r.personSeq !== null);
  if (resolved) return resolved.personSeq;
  if (rec.people.length === 1 && rec.intents.includes("send_crypto")) return newPersonSeqs.get(nameKey(rec.people[0]!)) ?? null;
  return null;
}

/** The mentions to add, persons first then the rest (addresses link to `link`). */
export function mentionInputs(rec: TurnRecord): { people: SessionMentionInput[]; rest: (link: number | null) => SessionMentionInput[] } {
  return {
    people: rec.people.map((value) => ({ kind: "person" as const, value })),
    rest: (link) => [
      ...rec.addresses.map((a) => ({ kind: a.kind, value: a.value, linkedTo: link })),
      ...rec.tokens.map((value) => ({ kind: "token" as const, value })),
    ],
  };
}
