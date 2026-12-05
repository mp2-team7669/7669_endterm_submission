// @pipeline masking
/**
 * The toLlm() masking gate (docs/tasks/harness-pipeline.md §5, docs/tasks/masking-fix.md). ALWAYS ON: not a switch.
 *
 * Every string or object that goes to the LLM, the alignment API, or any other off-device model
 * passes through toLlm(). It is the only way to make a MaskedText, and the LLM transport accepts
 * nothing else.
 *
 * ONE PASS over the original text: every value to hide is first claimed as a span [start, end) of
 * the original string; overlaps are settled by rank; then the text is rewritten once, from the last
 * span to the first. Nothing reads text another step has already rewritten.
 *
 *   rank 0-4 (reserved: nothing may cut into them)
 *        API-key-shaped secret                 -> <SECRET_1>
 *        a URL in the user's words              -> https://host/<URL_1>  (host visible; elsewhere URLs stay)
 *        0x + 64 / 40 / 4+ hex, bare 20+ hex    -> TX_07de / ADDR_3fa2 / HEX_5d10 (or the slot ref);
 *                                                  zero-width characters between the digits are ignored
 *        ENS and look-alike name services       -> ENS_91bc
 *   rank 5-7  email, @handle, phone / 8-15 digits, "account 2"  -> <EMAIL_1> <HANDLE_1> <PHONE_1> <ACCT_1>
 *   rank 8    the current request's slot spans  -> {{slot.recipient}} (verified tokens, recurrence words visible)
 *   rank 9    names, in the user's words only    -> <PERSON_1> or the slot ref (names.ts)
 *   rank 10   the normaliser's entities          -> <AMT_1> (unit kept: "$50" -> "<AMT_1> USD"), <TIME_1>, <TOKEN_1>
 *   rank 11   any other standalone number in the user's words -> <AMT_n>
 *   An amount, time or token must stand alone: never glued to a letter, digit or `_` (a unit word may follow).
 *
 * The last scan (scanLeftovers): any 0x + 8 hex, any 20+ hex run, any 8-character piece of a vault
 * address / hash / hex value, a known name, a slot value, secret-like text. Anything left ->
 * MaskingRefused, and nothing is sent. The error names kinds, never values.
 */
import type { Entity } from "../intent/normalise";
import { normalise } from "../intent/normalise";
import { phraseExposure } from "../intent/likelyPhrase";
import { hiddenRuns } from "../intent/phraseViews";
import { joinedHex } from "./joinedHex";
import { scrubSecrets } from "../intent/secrets";
import { TOKEN_LISTS, SEPOLIA } from "../../chain/config";
import swapConfig from "../../swap/sepolia.json";
import type { MaskedText, RecipientLabel } from "../../schemas/harness";
import { canonical, VAULT_REF_IN_TEXT, type EntityVault, type RefType } from "./entities";
import { findNameSpans, namesNoOne, type NameSources } from "./names";
import { isLinkWord } from "./linkWord";

/** Token symbols shown to the model as they are. */
export const VERIFIED_TOKENS: ReadonlySet<string> = new Set(
  [
    ...swapConfig.tokens.filter((t) => t.verified).map((t) => t.symbol),
    ...(TOKEN_LISTS[SEPOLIA] ?? []).map((t) => t.symbol),
  ].map((s) => s.toUpperCase()),
);

/** Slots whose values may be shown (verified tokens, recurrence words, settings words). */
const TOKEN_SLOTS = new Set(["token", "from_token", "to_token"]);
const NAME_SLOTS = new Set(["recipient", "recipient_name"]);
const isKnownName = (text: string, known: readonly string[] = []) => known.some((n) => n.trim().toLowerCase() === text.trim().toLowerCase());
const VISIBLE_SLOTS = new Set(["recurrence", "period", "network", "action", "fiat", "relation"]);
/** Slots whose literal value must never appear in outgoing text (step 4). */
const SCANNED_SLOTS = new Set([
  "recipient",
  "recipient_name",
  "spender",
  "spender_name",
  "address",
  "target",
  "tx_hash",
  "amount",
  "start_time",
  "end_time",
  "time",
]);

const SLOT_REF_ANY = /\{\{slot\.[a-z][a-z0-9_]{0,39}\}\}/g;
const TXHASH_RE = /0x[0-9a-fA-F]{64}(?![0-9a-fA-F])/g;
const ADDR_RE = /0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g;
/** Lower-case only after canonical(); used case-insensitively. */
const ENS_RE = /(?<![\w.-])[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)*\.eth(?![\w-])/gi;
const UNIT_PREFIX: Record<string, string> = { $: "USD", "₹": "INR", "€": "EUR", "£": "GBP" };

export type LeakKind = "tx_hash" | "address" | "hex_fragment" | "hex_run" | "ens" | "secret" | "name" | "slot_value" | "ref_value" | "onion";

/** toLlm() found something it could not mask. Nothing was sent. */
export class MaskingRefused extends Error {
  override name = "MaskingRefused";
  constructor(readonly kinds: readonly LeakKind[]) {
    super(`toLlm refused to send: unmasked ${kinds.join(", ")}`);
  }
}

export interface MaskContext {
  vault: EntityVault;
  /** "saved contact" / "new address" for an address; contact names themselves are never sent. */
  labelOf?: (address: string) => RecipientLabel | undefined;
}

/** For the user's prompt: what the intent layer already found, with offsets into the same string. */
export interface MaskSpans {
  /** Normaliser entities. Computed with normalise() when absent. */
  entities?: readonly Entity[];
  /** The current request's slots that came from this text: name -> [start, end). */
  slots?: Readonly<Record<string, { span: readonly [number, number] }>>;
  /**
   * Set when this text is the user's own words: names are found and masked (names.ts), a URL keeps
   * only its host, and every standalone number is an amount. Never set for our prompts, tool output
   * or the model's echo, so a contact called "Max" cannot rewrite "max" in our own text.
   */
  user?: NameSources;
  /** Link/URL spans detected by TaggerV2 (e.g., bare domains, .onion, defanged/spoken links). */
  urlSpans?: ReadonlyArray<{ start: number; end: number }>;
  /** Sensitive PII/secret spans detected by TaggerV2 (PINs, passwords, OTPs, IDs, cards, IPs, addresses). */
  piiSpans?: ReadonlyArray<{ start: number; end: number }>;
}

export type JsonValue = string | number | boolean | null | readonly JsonValue[] | { readonly [k: string]: JsonValue };

/**
 * The only way to text a model may see. A string comes back masked; anything else comes back as
 * masked JSON. Throws MaskingRefused if anything sensitive is left.
 */
export function toLlm(value: JsonValue, ctx: MaskContext, spans?: MaskSpans): MaskedText {
  const out = typeof value === "string" ? maskString(value, ctx, spans) : JSON.stringify(maskJson(value, ctx));
  const leaks = scanLeftovers(out, ctx.vault, spans?.user?.knownNames ?? []);
  if (leaks.length) throw new MaskingRefused(leaks);
  return out as MaskedText;
}

/**
 * Our own fixed text (templates, repair messages): no entity rewriting, so "at most 0" stays as it is,
 * but the regex pass and the last scan still run. Throws if the text holds a value that would need
 * masking: a template must never carry one.
 */
export function fixedText(text: string, ctx: MaskContext): MaskedText {
  // Our own words: a contact called "Will" is not looked for here, so "you will" stays and is not refused.
  const out = maskString(text, ctx, { entities: [] }, true);
  const leaks = scanLeftovers(out, undefined, [], { ownText: true });
  if (leaks.length) throw new MaskingRefused(leaks);
  if (out !== text) throw new MaskingRefused(["slot_value"]);
  return out as MaskedText;
}

/**
 * Joins masked parts. The parts were checked one by one; the join is checked again for values. Not for part of a
 * phrase: the parts include our own prompts (rules that name "recovery" and "seed"), each user part had that check
 * when it was masked, and the sidecar checks every user message whole.
 */
export function joinMasked(parts: readonly MaskedText[], ctx: MaskContext, sep = "\n"): MaskedText {
  const out = parts.join(sep);
  const leaks = scanLeftovers(out, ctx.vault, [], { ownText: true });
  if (leaks.length) throw new MaskingRefused(leaks);
  return out as MaskedText;
}

function maskJson(value: JsonValue, ctx: MaskContext): JsonValue {
  if (typeof value === "string") return maskString(value, ctx);
  if (Array.isArray(value)) return value.map((v) => maskJson(v, ctx));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, maskJson(v as JsonValue, ctx)]));
  }
  return value;
}

/**
 * One claim on a span of the ORIGINAL string. All claims are collected first, overlaps are settled
 * by rank (lower wins), and only then is the text rewritten once, from the last span to the first.
 */
interface Claim {
  start: number;
  end: number;
  rank: number;
  rep: () => string;
}

/** Spec §2 rule 2: these are claimed before anything else, and nothing may cut into them. */
const RANK = {
  onion: -0.5,
  urlPath: 0,
  secret: 0,
  hidden: 0.5,
  joinedHex: 0.75,
  tx: 1,
  addr: 2,
  hex: 3,
  pii: 3.2,
  url: 3.5,
  ens: 4,
  email: 5,
  handle: 5,
  phone: 6,
  acct: 7,
  slot: 8,
  person: 9,
  personWord: 9.5,
  entity: 10,
  number: 11,
} as const;

const ZW = "[\\u200B-\\u200D\\u2060\\uFEFF]";
const ZW_RE = new RegExp(ZW, "g");
const H = `[0-9a-fA-F]${ZW}*`;
/**
 * `0x` / `0X` + hex, zero-width characters between the digits included (they are dropped from the value).
 * No left boundary: an address glued to an amount ("0.00100x…41C5") is still claimed first.
 */
const PREFIXED_HEX_RE = new RegExp(`0[xX](?:${H})+`, "g");
/** A bare run of 20+ hex characters: an address or hash pasted without its `0x`. */
const BARE_HEX_RE = new RegExp(`(?<![0-9A-Za-z_])(?:${H}){20,}(?![0-9A-Za-z_])`, "g");
const SECRET_RE = /(?:gsk_|sk-|AIza|xoxb-)[A-Za-z0-9_-]{10,}/g;
const URL_RE = /https?:\/\/[^\s<>"']+/gi;
/** ENS and the look-alike name services the outbound check also flags. */
const NAME_SERVICE_RE = /(?<![\w.-])[a-z0-9_-]{2,}(?:\.[a-z0-9_-]+)*\.(?:eth|bnb|sol|arb|base|op|matic|crypto|xyz)(?![\w-])/gi;
// Starts only at the start of a word: unanchored, a long run with no "@" was scanned again from every letter
// (quadratic: 100k letters took 6 s; goal 261201-seed-onion-guard).
const EMAIL_RE = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
/**
 * An onion address (goal 261201-seed-onion-guard): any host ending in `.onion` (subdomains, any length), or defanged
 * `[.]onion` / `(.)onion`, or "<host> dot onion" when the host is 16+ base32 letters (so "the dot onion site" is
 * not an address); with an optional scheme, port and path. Bounded quantifiers only.
 */
const ONION_LABEL = "[a-z0-9-]{1,63}";
export const ONION_RE = new RegExp(
  String.raw`(?<![a-z0-9.\-])(?:https?:\/\/)?(?:${ONION_LABEL}\.){0,8}(?:${ONION_LABEL}(?:\.|\[\.\]|\(\.\))onion|[a-z2-7]{16,63}\s{1,3}dot\s{1,3}onion)(?![a-z0-9\-])(?::\d{1,5})?(?:[/?#][^\s<>"']{0,2048})?`,
  "gi",
);
const HANDLE_RE = /(?<![A-Za-z0-9_])@[A-Za-z0-9_.]{3,}/g;
const PHONE_RE = /(?:\+\d{1,3}[-.\s]?)?(?:\(?\d{3}\)?[-.\s])\d{3}[-.\s]\d{4}(?!\d)|(?<![A-Za-z0-9_.])\d{8,15}(?![A-Za-z0-9_])/g;
const ACCT_RE = /\b(?:account|acct|wallet)\s*#?\s*\d+\b/gi;
/** A number standing on its own (spec §2 rule 3). */
const NUMBER_RE = /(?<![A-Za-z0-9_.,-])\d+(?:[.,]\d+)*(?![0-9_])/g;
/** Words a number may be glued to and still be an amount ("0.01eth", "5k"). */
const UNIT_WORDS = new Set(["eth", "wei", "gwei", "usd", "inr", "eur", "k", "m", "bn", "rs", "dollar", "dollars", "rupees"]);

const isWordChar = (c: string | undefined) => c !== undefined && /[\p{L}\p{N}_]/u.test(c);

/** `raw` with each span replaced by spaces of the same length: offsets are unchanged. */
function blankSpans(raw: string, spans: readonly { start: number; end: number }[]): string {
  let out = raw;
  for (const { start, end } of spans) out = out.slice(0, start) + " ".repeat(end - start) + out.slice(end);
  return out;
}

/** Spec §2 rule 3: nothing letter/digit/`_` on the left; on the right only a unit or token word. */
function standsAlone(raw: string, s: number, e: number): boolean {
  if (isWordChar(raw[s - 1])) return false;
  if (!isWordChar(raw[e])) return true;
  if (/\d|_/.test(raw[e]!)) return false;
  const word = /^\p{L}+/u.exec(raw.slice(e))?.[0] ?? "";
  if (isWordChar(raw[e + word.length])) return false;
  return UNIT_WORDS.has(word.toLowerCase()) || VERIFIED_TOKENS.has(word.toUpperCase());
}

/**
 * A slot's edges: each is a word edge, or the seam of a quantity and its unit ("0.001ETH", "5usdc"):
 * a digit, then a letter. Never a letter then a digit, or two digits: "2" inside "…D2E…" is no amount.
 */
export const onSlotEdges = (raw: string, s: number, e: number) => slotEdge(raw[s - 1], raw[s]) && slotEdge(raw[e - 1], raw[e]);
const slotEdge = (a: string | undefined, b: string | undefined) => !(isWordChar(a) && isWordChar(b)) || (/\p{N}/u.test(a!) && /\p{L}/u.test(b!));

const URL_TRAIL = /[.,;:!?)\]}]+$/;

/** `own`: our own fixed text; the current request's names are not looked for in it. */
function maskString(raw: string, ctx: MaskContext, spans?: MaskSpans, own = false): string {
  const { vault } = ctx;
  const user = spans?.user;
  const claims: Claim[] = [];
  const claim = (start: number, end: number, rank: number, rep: () => string) => {
    if (start >= 0 && end <= raw.length && start < end) claims.push({ start, end, rank, rep });
  };

  // structured values (spec §2 rule 2)
  for (const m of raw.matchAll(SECRET_RE)) claim(m.index, m.index + m[0].length, RANK.secret, () => vault.refFor(m[0], "SECRET"));
  for (const m of raw.matchAll(PREFIXED_HEX_RE)) {
    const value = `0x${m[0].slice(2).replace(ZW_RE, "")}`;
    const n = value.length - 2;
    const end = m.index + m[0].length;
    if (n === 64) claim(m.index, end, RANK.tx, () => refOrSlot(value, "TX", vault));
    else if (n === 40) claim(m.index, end, RANK.addr, () => addressRef(value, ctx));
    else claim(m.index, end, RANK.hex, () => refOrSlot(value, "HEX", vault)); // a short or split address ("0x5290"), a hex amount ("0x10")
  }
  // hex split by separators ("5290.8400.…", B-18) is one value; it outranks the pieces PREFIXED / BARE_HEX_RE claim
  for (const j of joinedHex(raw)) {
    const value = `0x${j.hex}`;
    if (j.hex.length === 64) claim(j.start, j.end, RANK.joinedHex, () => refOrSlot(value, "TX", vault));
    else if (j.hex.length === 40) claim(j.start, j.end, RANK.joinedHex, () => addressRef(value, ctx));
    else claim(j.start, j.end, RANK.joinedHex, () => refOrSlot(value, "HEX", vault));
  }
  for (const m of raw.matchAll(BARE_HEX_RE)) {
    const value = m[0].replace(ZW_RE, "");
    if (!/[a-f]/i.test(value)) continue; // all digits: a number, left to the amount passes
    claim(m.index, m.index + m[0].length, RANK.hex, () => refOrSlot(value, "HEX", vault));
  }
  // Amounts are found outside the hex just claimed, so "0.00100x…41C5" splits into the amount "0.0010" and the
  // address (spec intent-mask §6). Blanking keeps offsets; the output is still one rewrite of `raw`.
  const outside = blankSpans(raw, claims.filter((c) => c.rank === RANK.joinedHex || c.rank === RANK.tx || c.rank === RANK.addr || c.rank === RANK.hex));

  // An onion address is masked whole, in any text (tool output and web results too): the host is a random string
  // that can identify a person or service. The ".onion" stays readable (goal 261201-seed-onion-guard).
  for (const m of raw.matchAll(ONION_RE)) {
    const value = m[0].replace(URL_TRAIL, "");
    claim(m.index, m.index + value.length, RANK.onion, () => `${vault.refFor(value, "URL")}.onion`);
  }
  // A run of letters longer than any word (glued, padded, letters inserted) may be a phrase no detector can read: it
  // is hidden, in any text (goal 261201-phrase-window). When the detectors do read a phrase in the text, nothing is
  // hidden (hiding half of it would let the rest through): the last scan refuses the whole text.
  const hidden = hiddenRuns(raw);
  if (hidden.length && !scrubSecrets(raw).found.includes("mnemonic") && phraseExposure(raw).level !== "block") {
    for (const r of hidden) claim(r.start, r.end, RANK.hidden, () => vault.refFor(raw.slice(r.start, r.end), "SECRET"));
  }

  if (user) {
    // DECISION(url-host): scheme and host stay visible ("is uniswap.org legit?"); path, query and fragment are masked.
    for (const m of raw.matchAll(URL_RE)) {
      const url = m[0].replace(URL_TRAIL, "");
      const hostEnd = m.index + (/^https?:\/\/[^/?#]*/i.exec(url)?.[0].length ?? url.length);
      const rest = raw.slice(hostEnd, m.index + url.length);
      if (rest.replace(/^\//, "")) claim(hostEnd, m.index + url.length, RANK.urlPath, () => `/${vault.refFor(rest, "URL")}`);
    }
    for (const ps of spans?.piiSpans ?? []) {
      claim(ps.start, ps.end, RANK.pii, () => vault.refFor(raw.slice(ps.start, ps.end), "SECRET"));
    }
    for (const us of spans?.urlSpans ?? []) {
      claim(us.start, us.end, RANK.url, () => vault.refFor(raw.slice(us.start, us.end), "URL"));
    }
  }
  for (const m of raw.matchAll(NAME_SERVICE_RE)) claim(m.index, m.index + m[0].length, RANK.ens, () => refOrSlot(m[0], "ENS", vault));
  for (const m of raw.matchAll(EMAIL_RE)) claim(m.index, m.index + m[0].length, RANK.email, () => vault.refFor(m[0], "EMAIL"));
  for (const m of raw.matchAll(HANDLE_RE)) claim(m.index, m.index + m[0].length, RANK.handle, () => vault.refFor(m[0], "HANDLE"));
  for (const m of raw.matchAll(PHONE_RE)) claim(m.index, m.index + m[0].length, RANK.phone, () => vault.refFor(m[0], "PHONE"));
  for (const m of raw.matchAll(ACCT_RE)) claim(m.index, m.index + m[0].length, RANK.acct, () => vault.refFor(m[0], "ACCT"));

  // the current request's slots (spec §2 rule 4: placed by the caller's checked offsets)
  for (const [name, { span }] of Object.entries(spans?.slots ?? {})) {
    const [s, e] = span;
    if (s < 0 || e > raw.length || s >= e || !onSlotEdges(outside, s, e)) continue; // a claimed address's edge is a seam
    const text = raw.slice(s, e);
    if (TOKEN_SLOTS.has(name) && VERIFIED_TOKENS.has(text.toUpperCase())) continue;
    // "what does Vitalik think", "send my son 5$" keep their meaning, unless the name is a saved contact (Q9)
    if (NAME_SLOTS.has(name) && namesNoOne(text) && !isKnownName(text, user?.knownNames)) continue;
    if (VISIBLE_SLOTS.has(name)) {
      claim(s, e, RANK.slot, () => text);
      continue;
    }
    claim(s, e, RANK.slot, () => `{{slot.${name}}}${unitOf(text)}`);
  }

  // names, in the user's own words only (spec §3)
  if (user) {
    for (const [s, e0] of findNameSpans(raw, user)) {
      const e = /'s$/i.test(raw.slice(s, e0)) ? e0 - 2 : e0;
      claim(s, e, RANK.person, () => refOrSlot(raw.slice(s, e), "PERSON", vault));
      // each word too, so "Gupta" is still masked when a slot already took "Anirudh"
      for (const w of raw.slice(s, e).matchAll(/\S+/g)) {
        if (w[0].length === e - s) continue;
        const ws = s + w.index;
        claim(ws, ws + w[0].length, RANK.personWord, () => refOrSlot(w[0], "PERSON", vault));
      }
    }
  }

  // the current request's names (a contact name) wherever they appear, e.g. in context or a later message
  for (const { value, slot } of own ? [] : vault.sensitiveValues()) {
    if (!slot || !SCANNED_SLOTS.has(slot) || /\d/.test(value) || value.trim().length < 3) continue;
    if (NAME_SLOTS.has(slot) && namesNoOne(value) && !isKnownName(value, user?.knownNames)) continue;
    for (const m of raw.matchAll(wordRe(value.trim(), "giu"))) claim(m.index, m.index + m[0].length, RANK.person, () => `{{slot.${slot}}}`);
  }

  // the normaliser's entities
  let entities: readonly Entity[] = spans?.entities ?? [];
  if (!spans?.entities) {
    try {
      entities = normalise(raw).entities;
    } catch {
      entities = []; // the structured claims and the last check still run
    }
  }
  for (const ent of entities) {
    const { start: s, end: e } = ent;
    if (s < 0 || e > raw.length || s >= e) continue;
    const text = raw.slice(s, e);
    if ((ent.type === "AMT" || ent.type === "TIME") && !standsAlone(outside, s, e)) continue;
    if (ent.type === "TOKEN" && (!onSlotEdges(outside, s, e) || isLinkWord(raw, s, e))) continue;
    const rep = maskEntity(ent.type, text, ctx);
    if (rep !== null) claim(s, e, RANK.entity, () => rep);
  }
  for (const t of user?.taggerTokens ?? []) {
    if (t.tag !== "tok_src" && t.tag !== "tok_dst") continue;
    if (t.start < 0 || t.end > raw.length || t.start >= t.end) continue;
    if (!onSlotEdges(outside, t.start, t.end)) continue;
    const text = raw.slice(t.start, t.end);
    if (isLinkWord(raw, t.start, t.end)) continue;
    claim(t.start, t.end, RANK.entity, () => refOrSlot(text, "TOKEN", vault));
  }

  // any other number in the user's words is treated as an amount
  if (user) {
    for (const m of outside.matchAll(NUMBER_RE)) {
      if (standsAlone(outside, m.index, m.index + m[0].length)) claim(m.index, m.index + m[0].length, RANK.number, () => refOrSlot(m[0], "AMT", vault));
    }
  }

  // settle overlaps: lower rank first, then earlier, then longer; a claim touching an accepted one is dropped.
  // Taken characters are marked, so each claim checks only its own span (comparing it with every accepted claim
  // was quadratic in long text; goal 261201-seed-onion-guard).
  const taken = new Uint8Array(raw.length);
  const accepted: Claim[] = [];
  for (const c of claims.sort((a, b) => a.rank - b.rank || a.start - b.start || b.end - a.end)) {
    if (taken.subarray(c.start, c.end).includes(1)) continue;
    taken.fill(1, c.start, c.end);
    accepted.push(c);
  }
  // refs are made in reading order, so <AMT_1> is the first amount in the text
  accepted.sort((a, b) => a.start - b.start);
  const texts = accepted.map((c) => c.rep());
  // one rewrite, in one pass (rebuilding the whole string once per claim was quadratic too)
  const parts: string[] = [];
  let pos = 0;
  accepted.forEach((c, i) => {
    parts.push(raw.slice(pos, c.start), texts[i]!);
    pos = c.end;
  });
  parts.push(raw.slice(pos));
  return parts.join("");
}

function maskEntity(type: Entity["type"], text: string, ctx: MaskContext): string | null {
  const { vault } = ctx;
  switch (type) {
    case "ADDR":
      return addressRef(text, ctx);
    case "ENS":
      return refOrSlot(text, "ENS", vault);
    case "TXHASH":
      return refOrSlot(text, "TX", vault);
    case "HEX":
      return refOrSlot(text, "HEX", vault);
    case "TIME":
    case "RECUR":
      // Keep times and dates visible (and claim the span so NUMBER_RE won't mask digits inside them as AMT).
      return text;
    case "TOKEN":
      return refOrSlot(text, "TOKEN", vault);
    case "AMT":
      return amountRef(text, vault);
    case "URL":
      return null; // a URL in the user's words is claimed above (host kept); elsewhere it stays
  }
}

function refOrSlot(value: string, type: RefType, vault: EntityVault): string {
  const slot = vault.slotFor(value, type);
  return slot ? `{{slot.${slot}}}` : vault.refFor(value, type);
}

function addressRef(value: string, ctx: MaskContext): string {
  const slot = ctx.vault.slotFor(value, "ADDR");
  if (slot) return `{{slot.${slot}}}`;
  const label = ctx.labelOf?.(value);
  const ref = ctx.vault.refFor(value, "ADDR");
  return label ? `${ref} (${label})` : ref;
}

/** "$50" -> "<AMT_1> USD", "12%" -> "<AMT_1> percent". The number itself is masked; the unit word is kept. */
function amountRef(text: string, vault: EntityVault): string {
  return refOrSlot(stripUnit(text), "AMT", vault) + unitOf(text);
}

/** The unit word a currency sign or % stands for, with a leading space; "" when there is none. */
function unitOf(text: string): string {
  const t = text.trim();
  const sign = UNIT_PREFIX[t[0] ?? ""];
  if (sign) return ` ${sign}`;
  return t.endsWith("%") ? " percent" : "";
}

function stripUnit(text: string): string {
  let t = text.trim();
  if (UNIT_PREFIX[t[0] ?? ""]) t = t.slice(1).trim();
  if (t.endsWith("%")) t = t.slice(0, -1).trim();
  return t;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Step 4: what must never be in outgoing text (spec §2 rule 7). Exported for the fakes and the
 * sidecar's own last check (the brand is lost across the bridge). Returns kinds only, never values.
 * `names`: names that must not appear as whole words (the user's own text only; see toLlm).
 */
export function scanLeftovers(text: string, vault?: EntityVault, names: readonly string[] = [], opts: { ownText?: boolean } = {}): LeakKind[] {
  const kinds = new Set<LeakKind>();
  // zero-width characters cannot hide a value: they are removed before every check
  const flat = text.replace(ZW_RE, "");
  const bare = flat.replace(SLOT_REF_ANY, " zzref ").replace(VAULT_REF_IN_TEXT, " zzref ");
  if (new RegExp(TXHASH_RE.source).test(bare)) kinds.add("tx_hash");
  if (new RegExp(ADDR_RE.source).test(bare)) kinds.add("address");
  // parts of a value: checked on what is left once whole addresses and hashes are taken out
  const rest = bare.replace(new RegExp(TXHASH_RE.source, "g"), " ").replace(new RegExp(ADDR_RE.source, "g"), " ");
  if (/0x[0-9a-f]{8,}/i.test(rest)) kinds.add("hex_fragment");
  if ([...rest.matchAll(/[0-9a-f]{20,}/gi)].some((m) => /[a-f]/i.test(m[0])) || joinedHex(rest).length) kinds.add("hex_run");
  if (new RegExp(ENS_RE.source, "i").test(bare)) kinds.add("ens");
  if (new RegExp(ONION_RE.source, "i").test(bare)) kinds.add("onion");
  // Refs are built from BIP-39 words ("slot", "amount", "token", "time"), so a run of them looks like a
  // recovery phrase. Each ref counts as one non-BIP-39 word instead; a real phrase can hold at most one.
  if (scrubSecrets(bare).found.length) kinds.add("secret");
  // Part of a phrase, or one in disguise (goal 261201-seed-onion-guard). Not in our own prompt text: its rules name
  // the cue words ("recovery", "seed") next to list words, as the outbound scan's "system" scope already allows.
  if (!opts.ownText && phraseExposure(bare).level === "block") kinds.add("secret");
  // A run toLlm hides (goal 261201-phrase-window), still in the clear.
  if (!opts.ownText && hiddenRuns(bare).length) kinds.add("secret");
  for (const n of names) if (n.trim().length >= 2 && wordRe(n.trim(), "iu").test(bare)) kinds.add("name");

  if (vault) {
    const lower = bare.toLowerCase();
    for (const { type, value, slot } of vault.sensitiveValues()) {
      if (type === "ADDR" || type === "ENS" || type === "TX" || type === "HEX") {
        if (pieces(type === "ENS" ? value : value.replace(/^0x/, "")).some((p) => lower.includes(p))) kinds.add("ref_value");
      } else if (type === "SLOT" && slot && SCANNED_SLOTS.has(slot) && !(NAME_SLOTS.has(slot) && namesNoOne(value) && !isKnownName(value, names)) && containsValue(bare, value)) {
        kinds.add("slot_value");
      }
    }
  }
  // the generic hex kinds name only hex that no more specific kind already explains
  if (kinds.has("secret") || kinds.has("ref_value")) {
    kinds.delete("hex_run");
    kinds.delete("hex_fragment");
  }
  return [...kinds];
}

/** Every 8-character piece of a value (the whole value when shorter). */
function pieces(v: string): string[] {
  if (v.length <= 8) return [v];
  return Array.from({ length: v.length - 7 }, (_, i) => v.slice(i, i + 8));
}

const wordRe = (v: string, flags: string) => new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRe(v)}(?![\\p{L}\\p{N}_])`, flags);

/** Whole-word match. Short plain numbers ("1", "25") are left to the entity pass: too common to scan for. */
function containsValue(text: string, value: string): boolean {
  const v = value.trim();
  if (!v) return false;
  const plain = canonical(v, "AMT");
  if (/^[\d.]+$/.test(plain)) {
    const digits = plain.replace(/[^\d]/g, "");
    if (!plain.includes(".") && digits.length < 4) return false;
    return new RegExp(`(?<![\\d.])${escapeRe(plain)}(?![\\d]|\\.\\d)`).test(text.replace(/(\d),(?=\d{3})/g, "$1"));
  }
  if (v.length < 3) return false;
  return wordRe(v, "iu").test(text);
}
