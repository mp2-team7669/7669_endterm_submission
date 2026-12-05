/**
 * Preference classifier: which kind of lasting preference a user message states, if any.
 * TF-IDF (word 1–2 + char_wb 3–5) + LinearSVC, from config/pref_svm.json
 * (training/src/training/export_pref.py). The weights are scored by the intent layer's LexicalModel,
 * whose analyzers are a checked port of scikit-learn's.
 *
 * Output is the schema's PreferencePrediction ("Preference Extraction SVM: Output Schema", 23 Nov).
 * It only says what kind a message looks like. It never extracts a value and never saves anything:
 * an accepted prediction is at most a suggestion the user confirms.
 *
 * The normalisers are written here, not compiled from the asset: the file's copy must equal them,
 * so a model file can never bring its own regular expression.
 */
import { z } from "zod";
import { ASSET_FILES, type AssetSource } from "../intent/assets";
import { LexicalFile, LexicalModel } from "../intent/lexical";
import { pyStrip, S } from "../intent/normalise/pyre";
import { pyRe, sub } from "./pyregex";

export const PREF_LABELS = [
  "contact",
  "display_currency",
  "default_network",
  "default_account",
  "confirmation_style",
  "scheduled_job",
  "none",
] as const;
/**
 * A retrained model (goal contact-approval) splits `contact` into an add and a change, in this order.
 * Either label set loads, so a retrained pref_svm.json is a file swap.
 */
export const PREF_LABELS_SPLIT = [
  "contact_add",
  "contact_change",
  "display_currency",
  "default_network",
  "default_account",
  "confirmation_style",
  "scheduled_job",
  "none",
] as const;
/**
 * The shipped model (2026-11-29) adds safety_loosen before none: a message asking to make one of the
 * safety warnings less strict or off. It is never a preference (analyze drops it); the app only uses it
 * to offer a confirm card (safetyLoosen).
 */
export const PREF_LABELS_SAFETY = [...PREF_LABELS_SPLIT.slice(0, -1), "safety_loosen", "none"] as const;
/**
 * The chat-intent model (config/chat_svm.json, 2026-11-30): a separate file in the same format, so the
 * shipped preference labels are untouched. It only says what kind of message this is; code reads values.
 */
export const CHAT_LABELS = ["pnl", "price_alert", "conditional_trade", "none"] as const;
export type ChatLabel = (typeof CHAT_LABELS)[number];
export type PrefLabel = (typeof PREF_LABELS)[number] | (typeof PREF_LABELS_SPLIT)[number] | (typeof PREF_LABELS_SAFETY)[number] | ChatLabel;

/** Labels about contacts: never a preference. */
export const isContactLabel = (l: string): boolean => l === "contact" || l === "contact_add" || l === "contact_change";

/** What the model says about a message being a contact statement (goal contact-approval). */
export interface ContactSignal {
  /** `add` for `contact` (today's model) and `contact_add`; `change` for `contact_change`. */
  kind: "add" | "change";
  margin: number;
}

/** Chosen on 120 blind held-out prompts (2026-11-30): P&L routed 34/34 correct, 34/35 found; 0/685 real prompts routed. */
export const CHAT_INTENT_MARGIN = 0.2;

/** What the chat-intent model says a message is, with its margin; null when it isn't classified. */
export interface ChatIntent {
  label: ChatLabel;
  margin: number;
}

/** Chosen on hand-written held-out prompts (2026-11-29): 32/35 caught, 1/26 false triggers. */
export const SAFETY_LOOSEN_MARGIN = 0.2;

/** Longest message classified, as in the training schema (text maxLength 500). */
export const MAX_PREF_TEXT = 500;

/** The notebook's placeholder normalisation (section 3), in order. */
export const PREF_NORMALISERS = [
  { name: "txhash", regex: "\\b0x[a-f0-9]{64}\\b", flags: "i", replace: "<TXHASH>" },
  { name: "addr_full", regex: "\\b0x[a-f0-9]{40}\\b", flags: "i", replace: "<ADDR>" },
  { name: "addr_trunc", regex: "\\b0x[a-f0-9]{1,40}\\s?(?:…|\\.{2,3})\\s?[a-f0-9]{1,40}\\b", flags: "i", replace: "<ADDR>" },
  { name: "addr_ens", regex: "\\b(?:[a-z0-9][a-z0-9-]*\\.)+eth\\b", flags: "i", replace: "<ADDR>" },
  { name: "amount_symbol", regex: "[$₹€£¥]\\s?\\d[\\d,]*(?:\\.\\d+)?(?:\\s?[km]\\b)?", flags: "i", replace: "<AMOUNT>" },
  {
    name: "amount_unit",
    regex:
      "\\b\\d[\\d,]*(?:\\.\\d+)?(?:\\s?[km])?(?=\\s?(?:(?:eth|weth|wbtc|btc|usdc|usdt|dai|uni|op|matic|sol|bnb|avax|inr|usd|eur|gbp|jpy|aud|cad|aed|sgd|rupees?|rs|dollars?|bucks|euros?|gwei|wei)\\b|%))",
    flags: "i",
    replace: "<AMOUNT>",
  },
] as const;

// Python semantics (Unicode \b \d \s, re.I case folding incl. İ/ı): see pyregex.ts.
const COMPILED = PREF_NORMALISERS.map((p) => ({ rx: pyRe(p.regex, p.flags.includes("i")), replace: p.replace }));
const SPACE_RUN = new RegExp(`${S}+`, "gu");

/** Addresses, hashes and amounts become <ADDR>, <TXHASH> and <AMOUNT>, so the model never sees the values. */
export function normalisePref(text: string): string {
  let out = text;
  for (const { rx, replace } of COMPILED) out = sub(rx, replace, out);
  return pyStrip(out.replace(SPACE_RUN, " "));
}

const Pattern = z.strictObject({ name: z.string(), regex: z.string(), flags: z.string(), replace: z.string() });

export const PrefModelFile = z.strictObject({
  model_version: z.string().min(1).max(64),
  threshold: z.number().finite(),
  min_margin: z.number().finite().nonnegative(),
  patterns: z.array(Pattern),
  lexical: LexicalFile,
});
export type PrefModelFile = z.infer<typeof PrefModelFile>;

export interface PreferencePrediction {
  label: PrefLabel;
  /** LinearSVC decision_function per class (only the model's own labels): not probabilities. */
  scores: Partial<Record<PrefLabel, number>>;
  /** Top score minus the second. */
  margin: number;
  /** label ≠ none, top ≥ threshold and margin ≥ min_margin. */
  accepted: boolean;
  model_version: string;
}

export class PrefModel {
  private constructor(
    private readonly lexical: LexicalModel,
    /** PREF_LABELS, PREF_LABELS_SPLIT, PREF_LABELS_SAFETY or CHAT_LABELS, as the file says. */
    readonly labels: readonly PrefLabel[],
    readonly version: string,
    readonly threshold: number,
    readonly minMargin: number,
  ) {}

  /** Checks a parsed pref_svm.json; throws if it does not match what this code scores. */
  static fromFile(raw: unknown): PrefModel {
    const f = PrefModelFile.parse(raw);
    const labels = [PREF_LABELS, PREF_LABELS_SPLIT, PREF_LABELS_SAFETY, CHAT_LABELS].find((set) => JSON.stringify(f.lexical.labels) === JSON.stringify(set));
    if (!labels) throw new Error("pref_svm.json: labels differ from PREF_LABELS, PREF_LABELS_SPLIT, PREF_LABELS_SAFETY and CHAT_LABELS");
    if (JSON.stringify(f.patterns) !== JSON.stringify(PREF_NORMALISERS)) throw new Error("pref_svm.json: normalisers differ from the ones in code");
    return new PrefModel(new LexicalModel(f.lexical), labels, f.model_version, f.threshold, f.min_margin);
  }

  static async load(assets: AssetSource, file: string = ASSET_FILES.prefModel): Promise<PrefModel> {
    return PrefModel.fromFile(await assets.json(file));
  }

  /** Null for an empty message or one over MAX_PREF_TEXT: those are not classified. Never throws on text. */
  classify(text: string): PreferencePrediction | null {
    if (!text.trim() || text.length > MAX_PREF_TEXT) return null;
    const s = this.lexical.logits(normalisePref(text));
    // highest first; a tie keeps the labels' order, as Python's stable sort does
    const order = this.labels.map((_, i) => i).sort((a, b) => s[b]! - s[a]!);
    const top = order[0]!;
    const margin = s[top]! - s[order[1]!]!;
    const label = this.labels[top]!;
    return {
      label,
      scores: Object.fromEntries(this.labels.map((l, i) => [l, s[i]!])) as Partial<Record<PrefLabel, number>>,
      margin,
      accepted: label !== "none" && s[top]! >= this.threshold && margin >= this.minMargin,
      model_version: this.version,
    };
  }

  /**
   * Whether the model reads the message as making a safety warning less strict. Its own margin, not
   * min_margin: a yes only offers a confirm card, which the user can cancel. False for older models.
   */
  safetyLoosen(text: string): boolean {
    const p = this.classify(text);
    return p !== null && p.label === "safety_loosen" && p.margin >= SAFETY_LOOSEN_MARGIN;
  }

  /** The chat-intent model's label and margin (CHAT_LABELS files only); null for other models or unclassified text. */
  chatIntent(text: string): ChatIntent | null {
    if (this.labels !== CHAT_LABELS) return null;
    const p = this.classify(text);
    return p ? { label: p.label as ChatLabel, margin: p.margin } : null;
  }

  /** The message as a contact statement, if the model accepts it as one; null otherwise. */
  contactSignal(text: string): ContactSignal | null {
    const p = this.classify(text);
    if (!p || !p.accepted || !isContactLabel(p.label)) return null;
    return { kind: p.label === "contact_change" ? "change" : "add", margin: p.margin };
  }
}
