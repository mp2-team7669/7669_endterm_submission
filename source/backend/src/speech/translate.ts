// @pipeline voice-input
/**
 * Spanish voice transcripts → English for the (English-trained) pipeline, on this computer only, without letting
 * the translation change a transaction value.
 *
 *   original Spanish ──protect()──► "Envía ENT0 ENT1 a ENT2 en ENT3." ──Opus-MT──► "Send ENT0 ENT1 to ENT2 on ENT3."
 *                                                                        └─ placeholders filled back ─► English
 *
 * protect() takes the values from the intent layer's own entity extractor (amounts, token symbols, addresses, ENS
 * names, transaction hashes) plus a fixed list of network names, so the model never sees them (unmasked, it turned
 * "Sepolia" into "Sepola" every time). check() then refuses the translation (`problems` non-empty = uncertain, the
 * user can't send it) when:
 *   - a placeholder is missing or repeated, or an unknown one appears;
 *   - the English has an amount, token, address, ENS name or hash that the Spanish doesn't;
 *   - a value the English parser reads (amount, tokens, recipient, network) is not in the Spanish;
 *   - an amount uses a decimal comma ("0,5", "1,000"): Spanish and English read it differently, so it is never
 *     interpreted; the user edits it.
 * Nothing is repaired: a problem is shown and the user edits, records again or cancels.
 */
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { classifyIntent, normalise } from "../pipeline/intent";
import { SpeechError } from "./audio";
import { TRANSLATOR, type VoiceConfig } from "./config";

export interface Translator {
  translate(text: string): Promise<string>;
}

export type ProtectedKind = "amount" | "token" | "address" | "ens" | "txhash" | "network";
export interface ProtectedValue {
  kind: ProtectedKind;
  /** Exactly as in the original transcript. */
  value: string;
  /** Offsets into the original transcript. */
  start: number;
  end: number;
  placeholder: string;
}

export interface Translation {
  /** The transcript as the user said it (or edited it). */
  original: string;
  /** What the pipeline receives. */
  english: string;
  values: ProtectedValue[];
  /** Why the translation can't be trusted; empty = checked. Never empty-and-wrong by design: when unsure, a problem. */
  problems: string[];
  translationMs: number;
}

const ENTITY_KINDS: Readonly<Record<string, ProtectedKind>> = { AMT: "amount", TOKEN: "token", ADDR: "address", ENS: "ens", TXHASH: "txhash" };
const NETWORKS = /\b(?:ethereum|sepolia|holesky|goerli|mainnet|arbitrum|optimism|polygon)\b/gi;
/** "Base" only capitalised and not first: in Spanish (and English) "base" is also an ordinary word. */
const BASE_NETWORK = /(?<=\S\s+)\bBase\b/g;

/** Network names in a transcript, in text order (shared with the review's highlighting). */
export function networkSpans(text: string): { start: number; end: number }[] {
  return [...text.matchAll(NETWORKS), ...text.matchAll(BASE_NETWORK)].map((m) => ({ start: m.index, end: m.index + m[0].length })).sort((x, y) => x.start - y.start);
}
const DECIMAL_COMMA = /\d+,\d+/g;
const PLACEHOLDER = /\bENT\d+\b/gi;

const kindName: Readonly<Record<ProtectedKind, string>> = { amount: "amount", token: "token", address: "address", ens: "ENS name", txhash: "transaction hash", network: "network" };

/** The transcript with every protected value replaced by ENT0, ENT1, … in text order. */
export function protect(original: string): { masked: string; values: ProtectedValue[]; problems: string[] } {
  const problems: string[] = [];
  for (const m of original.matchAll(DECIMAL_COMMA)) {
    problems.push(`"${m[0]}" uses a decimal comma, which Spanish and English read differently. Edit it with a point (for example 0.5) if that is the amount you said.`);
  }
  if (/\bENT\d+\b/i.test(original)) problems.push('The transcript contains text like "ENT0", which the translation check uses itself. Edit it out.');

  const found: Omit<ProtectedValue, "placeholder">[] = [];
  for (const e of normalise(original).entities) {
    const kind = ENTITY_KINDS[e.type];
    if (kind) found.push({ kind, value: original.slice(e.start, e.end), start: e.start, end: e.end });
  }
  for (const n of networkSpans(original)) found.push({ kind: "network", value: original.slice(n.start, n.end), ...n });
  const spans = found.filter((s, i) => s.end > s.start && !found.slice(0, i).some((k) => s.start < k.end && k.start < s.end)).sort((a, b) => a.start - b.start);

  let masked = "";
  let at = 0;
  const values = spans.map((s, i) => {
    masked += original.slice(at, s.start) + `ENT${i}`;
    at = s.end;
    return { ...s, placeholder: `ENT${i}` };
  });
  return { masked: masked + original.slice(at), values, problems };
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const contains = (text: string, value: string) => new RegExp(`(?<![\\p{L}\\p{N}])${escape(value)}(?![\\p{L}\\p{N}])`, "iu").test(text);

/** The English with placeholders filled back, and every reason it can't be trusted. */
export async function check(original: string, values: readonly ProtectedValue[], translated: string): Promise<{ english: string; problems: string[] }> {
  const problems: string[] = [];
  let english = translated;
  for (const v of values) {
    const at = new RegExp(`\\b${v.placeholder}\\b`, "g");
    const n = (translated.match(at) ?? []).length;
    if (n !== 1) problems.push(`The translation ${n === 0 ? "dropped" : "repeated"} the ${kindName[v.kind]} "${v.value}".`);
    english = english.replace(at, () => v.value);
  }
  const known = new Set(values.map((v) => v.placeholder.toUpperCase()));
  for (const m of translated.matchAll(PLACEHOLDER)) if (!known.has(m[0].toUpperCase())) problems.push("The translation produced a value that was not in what you said.");

  const said = (value: string) => values.some((v) => v.value.toLowerCase() === value.toLowerCase()) || contains(original, value);
  for (const e of normalise(english).entities) {
    const kind = ENTITY_KINDS[e.type];
    const value = english.slice(e.start, e.end);
    if (kind && !said(value)) problems.push(`The translation has the ${kindName[kind]} "${value}", which is not in what you said.`);
  }
  // what the pipeline will read from the English must be in the Spanish, word for word
  for (const task of (await classifyIntent(english)).tasks) {
    for (const [name, slot] of Object.entries(task.slots)) {
      if (!READ_SLOTS.has(name)) continue;
      const value = english.slice(slot.span[0], slot.span[1]);
      if (!said(value)) problems.push(`PAWS would read "${value}" (${name.replace(/_/g, " ")}) from the translation, but it is not in what you said.`);
    }
  }
  return { english, problems: [...new Set(problems)] };
}

/** The slots that become values on a review card. */
const READ_SLOTS = new Set(["amount", "token", "from_token", "to_token", "recipient", "recipient_name", "spender", "spender_name", "network"]);

/** Spanish → checked English. An empty `problems` is the only way the English may be sent. */
export async function translateChecked(original: string, translator: Translator, now: () => number = performance.now.bind(performance)): Promise<Translation> {
  const p = protect(original);
  const t0 = now();
  const translated = await translator.translate(p.masked);
  const translationMs = now() - t0;
  const c = await check(original, p.values, translated);
  return { original, english: c.english, values: p.values, problems: [...p.problems, ...c.problems], translationMs };
}

/** The translator's files are there with their exact sizes (`pnpm harness models pull translator` checks SHA-256). */
export function checkTranslator(dir: string): void {
  const pull = `pnpm harness models pull translator (about ${Math.round(TRANSLATOR.files.reduce((a, f) => a + f.bytes, 0) / 2 ** 20)} MiB)`;
  for (const f of TRANSLATOR.files) {
    const path = join(dir, f.path);
    if (!existsSync(path)) throw new SpeechError("translator_missing", `The Spanish-to-English translator (${TRANSLATOR.name}) is not installed (${path} is missing). Get it once with: ${pull}.`);
    if (statSync(path).size !== f.bytes) throw new SpeechError("translator_missing", `${path} is not the expected file (a broken download?). Run: ${pull}.`);
  }
}

/** Opus-MT es→en through transformers.js + ONNX Runtime, from local files only; it never downloads. */
export class OpusMtTranslator implements Translator {
  private constructor(private readonly run: (text: string) => Promise<string>) {}

  static async load(modelsDir: string, translatorDir: string): Promise<OpusMtTranslator> {
    checkTranslator(translatorDir);
    const { AutoTokenizer, AutoModelForSeq2SeqLM, env } = await import("@huggingface/transformers");
    env.allowRemoteModels = false;
    env.allowLocalModels = true;
    env.localModelPath = modelsDir.endsWith("/") ? modelsDir : `${modelsDir}/`;
    const tokenizer = await AutoTokenizer.from_pretrained(TRANSLATOR.id);
    const model = await AutoModelForSeq2SeqLM.from_pretrained(TRANSLATOR.id, { dtype: "fp32" });
    return new OpusMtTranslator(async (text) => {
      const inputs = await tokenizer(text);
      // greedy: the same input always gives the same English
      const out = await model.generate({ ...inputs, max_new_tokens: 256, num_beams: 1, do_sample: false });
      const ids = "tolist" in out ? out.tolist() : [];
      const first = ids[0];
      if (!Array.isArray(first)) throw new SpeechError("translation_failed", "The translator returned nothing.");
      return tokenizer.decode(first, { skip_special_tokens: true }).trim();
    });
  }

  translate(text: string): Promise<string> {
    return this.run(text);
  }
}

let cached: Promise<Translator> | undefined;

/** The Opus-MT translator, loaded once per process on first use (the first Spanish transcript); a failed load is retried next time. */
export function loadTranslator(cfg: Pick<VoiceConfig, "modelsDir" | "translatorDir">): Promise<Translator> {
  cached ??= OpusMtTranslator.load(cfg.modelsDir, cfg.translatorDir).catch((e: unknown) => {
    cached = undefined; // a missing model can be pulled and tried again
    throw e;
  });
  return cached;
}
