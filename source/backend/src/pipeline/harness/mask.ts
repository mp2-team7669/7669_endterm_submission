/**
 * The toLlm() masking gate (docs/tasks/harness-pipeline.md §5). ALWAYS ON: not a switch.
 *
 * Every string or object that goes to the LLM, the alignment API, or any other off-device model
 * passes through toLlm(). It is the only way to make a MaskedText, and the LLM transport accepts
 * nothing else.
 *
 *   1. the current request's slot spans (user prompt only)  -> {{slot.recipient}}
 *        verified token symbols and recurrence words stay visible
 *   2. the normaliser's entities                             -> refs from the EntityVault
 *        ADDR / ENS / TXHASH / HEX -> ADDR_3fa2 / ENS_91bc / TX_07de / HEX_5d10 (or the slot ref)
 *        AMT  -> <AMT_1>, keeping the unit ("$50" -> "<AMT_1> USD", "12%" -> "<AMT_1> percent")
 *        TIME -> <TIME_1> when it has digits ("today" stays);  RECUR stays visible, time of day masked
 *        TOKEN -> visible if verified (swap/sepolia.json + chain/config.ts), else <TOKEN_1>
 *        URL  -> kept; addresses inside it are caught by step 3
 *   3. a regex pass for what the normaliser missed (hex inside URLs, odd spacing, JSON fields)
 *   4. the last scan: 0x40-hex, 0x64-hex, ENS names, secret-like text, and known slot values.
 *      Anything left -> MaskingRefused, and nothing is sent. The error names kinds, never values.
 *
 * Contact names are never sent: a name is a slot (recipient_name) and becomes {{slot.recipient_name}};
 * addresses may carry a label ("saved contact" / "new address") from labelOf().
 */
import type { Entity } from "../intent/normalise";
import { normalise } from "../intent/normalise";
import { scrubSecrets } from "../intent/secrets";
import { TOKEN_LISTS, SEPOLIA } from "../../chain/config";
import swapConfig from "../../swap/sepolia.json";
import type { MaskedText, RecipientLabel } from "../../schemas/harness";
import { canonical, VAULT_REF_IN_TEXT, type EntityVault, type RefType } from "./entities";

/** Token symbols shown to the model as they are. */
export const VERIFIED_TOKENS: ReadonlySet<string> = new Set(
  [
    ...swapConfig.tokens.filter((t) => t.verified).map((t) => t.symbol),
    ...(TOKEN_LISTS[SEPOLIA] ?? []).map((t) => t.symbol),
  ].map((s) => s.toUpperCase()),
);

/** Slots whose values may be shown (verified tokens, recurrence words, settings words). */
const TOKEN_SLOTS = new Set(["token", "from_token", "to_token"]);
const VISIBLE_SLOTS = new Set(["recurrence", "period", "network", "action", "fiat"]);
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
const HEX_RE = /0x[0-9a-fA-F]{16,}/g;
/** Lower-case only after canonical(); used case-insensitively. */
const ENS_RE = /(?<![\w.-])[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)*\.eth(?![\w-])/gi;
const TIME_OF_DAY_RE = /\b\d{1,2}(?::\d{2})?\s?(?:am|pm)\b|\b\d{1,2}:\d{2}\b/gi;
const UNIT_PREFIX: Record<string, string> = { $: "USD", "₹": "INR", "€": "EUR", "£": "GBP" };

export type LeakKind = "tx_hash" | "address" | "ens" | "secret" | "slot_value" | "ref_value";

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
}

export type JsonValue = string | number | boolean | null | readonly JsonValue[] | { readonly [k: string]: JsonValue };

/**
 * The only way to text a model may see. A string comes back masked; anything else comes back as
 * masked JSON. Throws MaskingRefused if anything sensitive is left.
 */
export function toLlm(value: JsonValue, ctx: MaskContext, spans?: MaskSpans): MaskedText {
  const out = typeof value === "string" ? maskString(value, ctx, spans) : JSON.stringify(maskJson(value, ctx));
  const leaks = scanLeftovers(out, ctx.vault);
  if (leaks.length) throw new MaskingRefused(leaks);
  return out as MaskedText;
}

/**
 * Our own fixed text (templates, repair messages): no entity rewriting, so "at most 0" stays as it is,
 * but the regex pass and the last scan still run. Throws if the text holds a value that would need
 * masking: a template must never carry one.
 */
export function fixedText(text: string, ctx: MaskContext): MaskedText {
  const out = toLlm(text, ctx, { entities: [] });
  if (out !== text) throw new MaskingRefused(["slot_value"]);
  return out;
}

/** Joins masked parts. The parts were checked one by one; the join is checked again. */
export function joinMasked(parts: readonly MaskedText[], ctx: MaskContext, sep = "\n"): MaskedText {
  const out = parts.join(sep);
  const leaks = scanLeftovers(out, ctx.vault);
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

interface Replacement {
  start: number;
  end: number;
  text: string;
}

function maskString(raw: string, ctx: MaskContext, spans?: MaskSpans): string {
  const { vault } = ctx;
  const reps: Replacement[] = [];
  const free = (s: number, e: number) => reps.every((r) => e <= r.start || s >= r.end);

  // 1. slot spans
  for (const [name, { span }] of Object.entries(spans?.slots ?? {})) {
    const [s, e] = span;
    if (s < 0 || e > raw.length || s >= e || !free(s, e)) continue;
    const text = raw.slice(s, e);
    if (TOKEN_SLOTS.has(name) && VERIFIED_TOKENS.has(text.toUpperCase())) continue;
    if (VISIBLE_SLOTS.has(name)) {
      reps.push({ start: s, end: e, text: maskTimes(text, vault) });
      continue;
    }
    reps.push({ start: s, end: e, text: `{{slot.${name}}}${unitOf(text)}` });
  }

  // 2. entities
  let entities: readonly Entity[] = spans?.entities ?? [];
  if (!spans?.entities) {
    try {
      entities = normalise(raw).entities;
    } catch {
      entities = []; // steps 3 and 4 still run
    }
  }
  for (const ent of entities) {
    const { start: s, end: e } = ent;
    if (s < 0 || e > raw.length || s >= e || !free(s, e)) continue;
    const text = raw.slice(s, e);
    const rep = maskEntity(ent.type, text, ctx);
    if (rep !== null) reps.push({ start: s, end: e, text: rep });
  }

  let out = raw;
  for (const r of reps.sort((a, b) => b.start - a.start)) out = out.slice(0, r.start) + r.text + out.slice(r.end);

  // 3. regex pass (longest pattern first, so a tx hash is not read as an address)
  out = out.replace(TXHASH_RE, (m) => refOrSlot(m, "TX", vault));
  out = out.replace(ADDR_RE, (m) => addressRef(m, ctx));
  out = out.replace(HEX_RE, (m) => refOrSlot(m, "HEX", vault));
  out = out.replace(ENS_RE, (m) => refOrSlot(m, "ENS", vault));
  // names the user gave (a contact name) wherever they appear, e.g. in context or a later message
  for (const { value, slot } of vault.sensitiveValues()) {
    if (!slot || !SCANNED_SLOTS.has(slot) || /\d/.test(value) || value.trim().length < 3) continue;
    out = out.replace(wordRe(value.trim(), "giu"), `{{slot.${slot}}}`);
  }
  return out;
}

const wordRe = (v: string, flags: string) => new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRe(v)}(?![\\p{L}\\p{N}_])`, flags);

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
      // exact dates and times only; relative words ("today", "next friday") stay visible.
      // DECISION(relative-time-masking): whether relative time words should be masked too is still
      // open (team to revisit). Changing it means returning refOrSlot(...) here for every TIME.
      return /\d/.test(text) ? refOrSlot(text, "TIME", vault) : null;
    case "RECUR":
      return maskTimes(text, vault);
    case "TOKEN":
      return VERIFIED_TOKENS.has(text.toUpperCase()) ? null : refOrSlot(text, "TOKEN", vault);
    case "AMT":
      return amountRef(text, vault);
    case "URL":
      return null;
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

/** Recurrence words stay visible ("every friday"); an exact time of day in them does not. */
function maskTimes(text: string, vault: EntityVault): string {
  return text.replace(TIME_OF_DAY_RE, (m) => refOrSlot(m, "TIME", vault));
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Step 4: what must never be in outgoing text. Exported for the fakes and the sidecar's own last
 * check (the brand is lost across the bridge). Returns kinds only.
 */
export function scanLeftovers(text: string, vault?: EntityVault): LeakKind[] {
  const kinds = new Set<LeakKind>();
  if (new RegExp(TXHASH_RE.source).test(text)) kinds.add("tx_hash");
  if (new RegExp(ADDR_RE.source).test(text)) kinds.add("address");
  if (new RegExp(ENS_RE.source, "i").test(text)) kinds.add("ens");
  // Refs are built from BIP-39 words ("slot", "amount", "token", "time"), so a run of them looks like a
  // recovery phrase. Each ref counts as one non-BIP-39 word instead; a real phrase can hold at most one.
  if (scrubSecrets(text.replace(SLOT_REF_ANY, " zzref ").replace(VAULT_REF_IN_TEXT, " zzref ")).found.length) kinds.add("secret");

  if (vault) {
    const lower = text.toLowerCase();
    for (const { type, value, slot } of vault.sensitiveValues()) {
      if (type === "ADDR" || type === "ENS" || type === "TX" || type === "HEX") {
        if (lower.includes(value.startsWith("0x") ? value.slice(2) : value)) kinds.add("ref_value");
      } else if (type === "SLOT" && slot && SCANNED_SLOTS.has(slot) && containsValue(text, value)) {
        kinds.add("slot_value");
      }
    }
  }
  return [...kinds];
}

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
