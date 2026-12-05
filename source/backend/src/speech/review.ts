// @pipeline voice-input
/**
 * The review of a voice transcript, shared by the terminal (`/voice`, cli/harness/voice.ts) and the desktop app
 * (the bridge's voice.* methods, server/voice.ts): which values to highlight, what PAWS will read, whether the
 * language can be used, whether the text looks like a secret, and (Spanish) the checked English translation.
 *
 * Values come from the parser the pipeline itself uses (the intent layer's slots and entities), so the review shows
 * what PAWS will read. For Spanish the highlights are placed on the ORIGINAL words (highlightTranslation): each value
 * the English parse reads is located in the Spanish through the translation's protected values, never by guessing.
 * Display only: nothing here changes the text, corrects a value or decides anything. A misheard value that still
 * parses ("0.0180") looks like any other value; only the user can catch it. Callers pass text already cleaned of
 * control characters (the CLI's clean(), the bridge's), so every offset points into the text that is shown.
 */
import { classifyIntent, normalise, scrubSecrets } from "../pipeline/intent";
import { isVoiceLanguage, languageName, VOICE_LANGUAGES } from "./config";
import type { VoiceLanguage } from "./schema";
import type { TranscriptionResult } from "./transcriber";
import { networkSpans, translateChecked, type ProtectedKind, type Translation, type Translator } from "./translate";

export type SpanKind = "amount" | "token" | "address" | "ens" | "network" | "recipient" | "txhash";
/** The review-card value a span would become: what VOICE CHECK compares it with ("hash" is never on a card). */
export type Field = "amount" | "token" | "tokenOut" | "recipient" | "network" | "hash";
type Role = { kind: SpanKind; field: Field; label: string };
export type Span = Role & { start: number; end: number };
export interface Highlights {
  /** The transcript as shown (English: also what is sent). */
  text: string;
  /** The intent PAWS reads (the first task's), or null when it can't tell. */
  intent: string | null;
  /** Offsets into `text`, in text order, never overlapping. */
  spans: Span[];
  /** Looks like a transaction: a write intent, an address or ENS name, or an amount with a token. */
  financial: boolean;
}

export const VOICE_WARNING = "Please carefully verify all numbers, token symbols, recipient addresses and network names. Speech recognition may misinterpret these values.";

const SLOT_ROLES: Readonly<Record<string, Role>> = {
  amount: { kind: "amount", field: "amount", label: "amount" },
  token: { kind: "token", field: "token", label: "token" },
  from_token: { kind: "token", field: "token", label: "token you pay" },
  to_token: { kind: "token", field: "tokenOut", label: "token you get" },
  recipient: { kind: "address", field: "recipient", label: "recipient" },
  recipient_name: { kind: "recipient", field: "recipient", label: "recipient (name)" },
  network: { kind: "network", field: "network", label: "network" },
};
const ENS_RECIPIENT: Role = { kind: "ens", field: "recipient", label: "recipient (ENS name)" };
const ENTITY_ROLES: Readonly<Record<string, Role>> = {
  AMT: { kind: "amount", field: "amount", label: "amount" },
  TOKEN: { kind: "token", field: "token", label: "token" },
  ADDR: { kind: "address", field: "recipient", label: "address" },
  ENS: { kind: "ens", field: "recipient", label: "ENS name" },
  TXHASH: { kind: "txhash", field: "hash", label: "transaction hash" },
};
const NETWORK: Role = { kind: "network", field: "network", label: "network" };
const PROTECTED_ROLES: Readonly<Record<ProtectedKind, Role>> = {
  amount: { kind: "amount", field: "amount", label: "amount" },
  token: { kind: "token", field: "token", label: "token" },
  address: { kind: "address", field: "recipient", label: "address" },
  ens: { kind: "ens", field: "recipient", label: "ENS name" },
  txhash: { kind: "txhash", field: "hash", label: "transaction hash" },
  network: NETWORK,
};

export async function highlightTranscript(transcript: string): Promise<Highlights> {
  const text = transcript.trim();
  const intent = await classifyIntent(text);
  const found: Span[] = [];
  for (const task of intent.tasks) {
    for (const [name, slot] of Object.entries(task.slots)) {
      const role = SLOT_ROLES[name];
      if (!role) continue;
      const [start, end] = slot.span;
      found.push({ start, end, ...(role.kind === "address" && !slot.value.startsWith("0x") ? ENS_RECIPIENT : role) });
    }
  }
  for (const e of normalise(text).entities) {
    const role = ENTITY_ROLES[e.type];
    if (role) found.push({ start: e.start, end: e.end, ...role });
  }
  for (const n of networkSpans(text)) found.push({ ...n, ...NETWORK });
  const spans = withoutOverlaps(found);
  const has = (kind: SpanKind) => spans.some((s) => s.kind === kind);
  // a bare number ("my last 5 transactions") is highlighted but is not a transaction on its own
  const financial = intent.tasks.some((t) => t.mode === "write") || has("address") || has("ens") || (has("amount") && has("token"));
  return { text, spans, financial, intent: intent.tasks[0]?.intent ?? null };
}

/**
 * The original (Spanish) transcript highlighted with what PAWS reads from the English: each English span
 * is placed on the protected value it came from, or (names, which are not masked) on the same word in
 * the original. A value the English reads that the original doesn't have is not highlighted; check()
 * has already made that a problem. Protected values the English parse didn't place keep their own role.
 */
export async function highlightTranslation(t: Translation): Promise<Highlights> {
  const en = await highlightTranscript(t.english);
  const used = new Set<number>();
  const found: Span[] = [];
  for (const s of en.spans) {
    const value = en.text.slice(s.start, s.end).toLowerCase();
    const i = t.values.findIndex((v, k) => !used.has(k) && v.value.toLowerCase() === value);
    if (i >= 0) used.add(i);
    const at = i >= 0 ? t.values[i] : locate(t.original, value);
    if (at) found.push({ ...s, start: at.start, end: at.end });
  }
  for (const v of t.values) found.push({ start: v.start, end: v.end, ...PROTECTED_ROLES[v.kind] });
  return { text: t.original, spans: withoutOverlaps(found), financial: en.financial, intent: en.intent };
}

/** The whole word or phrase `value` in `text`, case-insensitive. */
function locate(text: string, value: string): { start: number; end: number } | undefined {
  const m = new RegExp(`(?<![\\p{L}\\p{N}])${value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}])`, "iu").exec(text);
  return m ? { start: m.index, end: m.index + m[0].length } : undefined;
}

/** Slots come first (they know the role), then entities, then network words; a later overlapping span is dropped. */
function withoutOverlaps(spans: readonly Span[]): Span[] {
  const kept: Span[] = [];
  for (const s of spans) if (s.end > s.start && !kept.some((k) => s.start < k.end && k.start < s.end)) kept.push(s);
  return kept.sort((a, b) => a.start - b.start);
}

/** The confirmation block's rows: [row, field it shows, shown even when missing (for a transaction)]. */
const SUMMARY: readonly [string, (s: Span) => boolean, boolean][] = [
  ["Amount", (s) => s.field === "amount", true],
  ["Token", (s) => s.field === "token", true],
  ["Token you get", (s) => s.field === "tokenOut", false],
  ["Recipient", (s) => s.field === "recipient" && s.kind !== "address", false],
  ["Address", (s) => s.kind === "address", false],
  ["Network", (s) => s.field === "network", true],
];
const NEEDS_RECIPIENT = new Set(["send_crypto", "transfer_nft", "create_schedule"]);

/** One row of "What PAWS will read": `text` null means a transaction value nobody said ("needs confirmation"). */
export interface SummaryRow {
  label: string;
  text: string | null;
  /** The highlighted value the row shows (none for the intent row or a missing value). */
  span: Span | null;
}

/**
 * "What PAWS will read" as rows: amount, token, token you get, recipient, address and network,
 * then any other highlighted value (a transaction hash). Empty when there is nothing to check. Informational:
 * it authorises nothing.
 */
export function summaryRows(h: Highlights): SummaryRow[] {
  if (!h.spans.length && !h.financial) return [];
  const row = (label: string, span: Span | null): SummaryRow => ({ label, span, text: span && h.text.slice(span.start, span.end) });
  const rows: SummaryRow[] = [];
  const shown = new Set<Span>();
  for (const [label, is, always] of SUMMARY) {
    const s = h.spans.find((x) => !shown.has(x) && is(x));
    if (s) shown.add(s);
    const recipientMissing = label === "Recipient" && !h.spans.some((x) => x.field === "recipient") && NEEDS_RECIPIENT.has(h.intent ?? "");
    if (s) rows.push(row(label, s));
    else if (h.financial && (always || recipientMissing)) rows.push(row(label, null));
  }
  for (const s of h.spans) if (!shown.has(s)) rows.push(row((s.label[0]?.toUpperCase() ?? "") + s.label.slice(1), s));
  return rows;
}

const LANGUAGES = Object.values(VOICE_LANGUAGES).join(" and ");

/**
 * Why a transcript's language can't be used, or null when it is English.
 * Forced-English (`-l en`) does not emit an auto-detection probability, so `languageProbability === null`
 * (or below `MIN_LANGUAGE_PROBABILITY`) is accepted as long as `language` is English (`"en"`).
 */
export function languageProblem(t: Pick<TranscriptionResult, "language" | "languageProbability">): string | null {
  if (!isVoiceLanguage(t.language)) return `Voice input understands ${LANGUAGES} only, and that sounded like ${languageName(t.language)}. Record again in ${LANGUAGES}, or type your message.`;
  return null;
}

/** A transcript that looks like a recovery phrase or key is discarded, never shown (an error in the check counts as yes). */
export function looksSecret(text: string): boolean {
  try {
    return scrubSecrets(text).found.length > 0;
  } catch {
    return true;
  }
}

/** The review of one transcript: English as heard, or Spanish with its checked translation. */
export interface Review {
  highlights: Highlights;
  translation: Translation | null;
}

/**
 * Highlights for an English transcript; the checked translation and highlights on the original for a Spanish one.
 * `text` is already cleaned. The translator is loaded only for Spanish; a missing one throws its SpeechError.
 */
/** Callers run it only after languageProblem, which passes English alone; the Spanish branch is kept but unused (goal 261202-voice-english). */
export async function reviewTranscript(text: string, language: VoiceLanguage, translator: () => Promise<Translator>): Promise<Review> {
  const original = text.trim();
  if (language === "en") return { highlights: await highlightTranscript(original), translation: null };
  const translation = await translateChecked(original, await translator());
  return { highlights: await highlightTranslation(translation), translation };
}
