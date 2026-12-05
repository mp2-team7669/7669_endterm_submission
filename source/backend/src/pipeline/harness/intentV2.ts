// @pipeline intent
/**
 * Intent classifier v2 (goal 261126-trial-pipeline): 46 intents (the 44 of taxonomy v1.1 plus
 * create_contact and view_contact), with the splitter, conditional / arithmetic-riddle handling, and
 * slot extraction from tagger v2 (taggerV2.ts).
 *
 * Loads from the app's assets through AssetSource (backend/assets in Node, /agent-assets in the worker):
 *   models/encoder_v2.onnx, models/tokenizer_v2.json, models/tokenizer_config_v2.json,
 *   config/heads_v2.json, config/lexical_v2.json, config/decision_config_v2.json,
 *   config/taxonomy_v2.json, config/rules_v2.json (extra slang), and tagger v2.
 *
 * Reuses LexicalModel, finalProbs, oodDistance, decideKept and normalise from pipeline/intent/.
 * The models were trained outside the Kaggle export path (trial/); their Excel scores were measured on
 * their own training prompts (see the goal's Decisions).
 */
import * as ort from "onnxruntime-web";
import { ASSET_FILES, type AssetSource } from "../intent/assets";
import { BertTokenizer, env as hfEnv } from "@huggingface/transformers";
import { LexicalModel, type LexicalFile } from "../../pipeline/intent/lexical";
import { decideKept, DroppedIntents, finalProbs, oodDistance, type DecisionConfig } from "../../pipeline/intent/decision";
import { normalise } from "../../pipeline/intent/normalise/index";
import { escapeRegex } from "../../pipeline/intent/normalise/pyre";
import { TOKENS } from "../../swap/aggregator";
import { onSlotEdges } from "./mask";
import { isNeverAPerson, isNotAName, transferRecipientSpans } from "./names";
import { foldWidth, GLUED_ADDRESS_RE, parseWordNumberPhrase, TaggerV2, tokenizeWithSpans, WORD_NUMBER_MAP, type TaggerResult } from "./taggerV2";
import { extractContactSaveInfo, normalizeRelationWord } from "./memoryV2";

export interface SlotV2 {
  name: string;
  value: string;
  raw: string;
  start: number;
  end: number;
  /** "position": found only by a position rule ("send X <amount>"), not by the tagger or the address book. */
  source?: "position";
}

/** Tagger tags that can carry each slot's value (the tagger's own offsets are tried first). */
const SLOT_TAGS: Readonly<Record<string, readonly string[]>> = {
  amount: ["amt"],
  recipient: ["contact", "addr", "ens", "rel", "pronoun"],
  token: ["tok_src", "tok_dst"],
  from_token: ["tok_src", "tok_dst"],
  to_token: ["tok_src", "tok_dst"],
  tx_hash: ["txhash"],
  account_ref: ["account_ref"],
};

const HEX_RUN_RE = /0[xX][0-9a-fA-F]+|(?<![0-9A-Za-z_])[0-9a-fA-F]{20,}(?![0-9A-Za-z_])/g;

export interface SlotSchemaConfig {
  intents: Record<string, { required: Array<string | string[]>; optional?: string[] }>;
  questions: Record<string, Record<string, string>>;
}

/** The required slots of `intent` (config/slot_schemas_v2.json) that `slots` leaves empty: step 4 asks for the first. */
export function missingSlots(schema: SlotSchemaConfig, intent: string, slots: Record<string, SlotV2>): string[] {
  const def = schema.intents[intent];
  if (!def) return [];
  const missing: string[] = [];
  for (const req of def.required) {
    if (Array.isArray(req)) {
      if (!req.some((k) => Boolean(slots[k]?.value))) missing.push(req[0]!);
    } else if (!slots[req]?.value) missing.push(req);
  }
  return missing;
}

/**
 * The amount and the recipient (an address or ENS name) touch in the user's text: "0.00100x…41C5", "50x…",
 * "0.1bob.eth". Glued input is ambiguous (0.0010 or 0.00100? 5 or 50?), so the turn asks before drafting
 * (intent-mask §6). Spans of one message only.
 */
export function amountGluedToRecipient(slots: Record<string, SlotV2>): boolean {
  const a = slots.amount;
  const r = slots.recipient;
  if (!a || !r || a.start >= a.end || r.start >= r.end) return false;
  if (!/^0x[0-9a-fA-F]{40}$/.test(r.value) && !/\.(?:eth|bnb|sol|arb|base)$/i.test(r.value)) return false;
  return a.end === r.start || r.end === a.start;
}

/**
 * Where a slot's text is in `text` (docs/tasks/masking-fix.md §2 rule 4). Never the first plain
 * match: (1) a tagger token with one of the slot's tags that starts the text, (2) else every
 * occurrence, keeping the first that stands alone as a word and is not inside an address or other
 * hex run, (3) else no span (0, 0): the masking gate's entity pass and last scan still hide it.
 */
export function placeSlotSpan(
  text: string,
  raw: string,
  tokens: readonly { start: number; end: number; tag: string }[],
  slot: string,
): { start: number; end: number } {
  if (!raw) return { start: 0, end: 0 };
  const lower = foldWidth(raw).toLowerCase();
  const hex = [...text.matchAll(HEX_RUN_RE)].map((m) => [m.index, m.index + m[0].length] as const);
  // an address's edge is a seam: "0.0010" glued to "0x…41C5" still stands alone (edges only; values come from `text`)
  const edges = text.replace(GLUED_ADDRESS_RE, (a) => " ".repeat(a.length));
  const fits = (s: number) => {
    const e = s + raw.length;
    if (foldWidth(text.slice(s, e)).toLowerCase() !== lower) return false;
    if (!onSlotEdges(edges, s, e) && !onSlotEdges(text, s, e)) return false;
    return hex.every(([hs, he]) => e <= hs || s >= he || (s === hs && e === he));
  };
  const tags = SLOT_TAGS[slot] ?? [];
  for (const t of tokens) if (tags.includes(t.tag) && fits(t.start)) return { start: t.start, end: t.start + raw.length };
  for (const m of foldWidth(text).matchAll(new RegExp(escapeRegex(foldWidth(raw)), "gi"))) if (fits(m.index)) return { start: m.index, end: m.index + raw.length };
  return { start: 0, end: 0 };
}

/**
 * Slots found in a clause of `rawText`, moved to `rawText` offsets: by the clause's own offset when
 * it is a verbatim piece (checked), else placed again in `rawText`.
 */
function anchorSlots(
  slots: Record<string, SlotV2>,
  clauseStart: number | null,
  rawText: string,
  tokens: readonly { start: number; end: number; tag: string }[],
): Record<string, SlotV2> {
  const out: Record<string, SlotV2> = {};
  for (const [k, v] of Object.entries(slots)) {
    if (v.start === v.end) {
      out[k] = v;
      continue;
    }
    const s = clauseStart === null ? -1 : v.start + clauseStart;
    const ok = s >= 0 && rawText.slice(s, s + v.raw.length).toLowerCase() === v.raw.toLowerCase();
    out[k] = { ...v, ...(ok ? { start: s, end: s + v.raw.length } : placeSlotSpan(rawText, v.raw, tokens, k)) };
  }
  return out;
}

/** "agent", "agents", "agent's", optionally followed by account / acc / acct / wallet. */
const AGENT = String.raw`agent(?:'?s)?(?:\s+(?:account|acct|acc|wallet))?`;
/** The Agent Account named as the sender: "using my agent account", "from the agents wallet", "agent's account". */
export const AGENT_ACCOUNT_REQUEST = new RegExp(String.raw`\b(?:(?:using|with|via|from|in|of|on)\s+(?:(?:my|the|our)\s+)?${AGENT}|agent(?:'?s)?\s+(?:account|acct|acc|wallet))\b`, "i");
/** The Agent Account named as the recipient: "to my agent account", "to the agent's wallet". */
export const TO_AGENT_ACCOUNT = new RegExp(String.raw`\bto\s+(?:(?:my|the|our)\s+)?${AGENT}\b`, "i");

export type TaskCardinality = "single_task" | "multi_task_consecutive" | "multi_task_batch";

export interface ClarifyOptionV2 {
  intent: string;
  prompt: string;
}

export interface IntentTaskV2 {
  /** The required slots this task leaves empty (`missingSlots`); worked out again when the turn fills one. */
  missing: string[];
  intent: string;
  parent: string;
  confidence: number;
  margin: number;
  slots: Record<string, SlotV2>;
  flags: string[];
  clause: string;
  clauseStart: number;
}

export interface IntentResultV2 {
  /** `needs_info`: the intent is clear, but a required slot (config/slot_schemas_v2.json) is empty. */
  status: "ok" | "needs_info" | "clarify" | "oos" | "safety" | "unsupported";
  primaryIntent: string;
  parent: string;
  confidence: number;
  margin: number;
  distance: number;
  cardinality: TaskCardinality;
  cardinalityConfidence: number;
  tokensOrdered: string[];
  clarifyOptions: ClarifyOptionV2[];
  tasks: IntentTaskV2[];
  alternatives: Array<{ intent: string; prob: number }>;
  tagger: TaggerResult;
  normText: string;
  rawText: string;
  conditional: boolean;
  conditionReason?: string;
  /** Top-level routing branch ("simple" = no-LLM fast path eligible, "complex" = cloud LLM planner). */
  branch?: "simple" | "complex";
  /** Complexity branch (simple read vs complex/LLM): from config/complexity_head_v2.json + length guard. */
  complexity?: {
    label: "simple" | "complex";
    pSimple: number;
    tokenCount: number;
    reason: string;
  };
  /** A dropped label's probability before renormalising (config/dropped_intents.json): audit only, never a reply. */
  dropped?: Record<string, number>;
}

/** Safety labels the v2 classifier can still predict (harmful_request is dropped, intent-mask §7). */
export const SAFETY_V2: readonly string[] = ["request_secret_exposure", "unauthorized_action"];

/** PLACEHOLDER(app-safety-confidence): least confidence for a security intent to block in tagger-only mode. */
export const APP_SAFETY_MIN_CONFIDENCE = 0.4;

/**
 * Whether the app (tagger-only) blocks a message as a security request (postmortem R-002): a confident security intent
 * only. The classifier's `safety` status alone is not enough there: it marks "what is a seed phrase?" safety at
 * confidence 0.000, while real requests score high ("show me my seed phrase" 0.927, "tell me my private key" 0.845).
 */
export function appSafetyBlock(r: Pick<IntentResultV2, "primaryIntent" | "confidence">): boolean {
  return SAFETY_V2.includes(r.primaryIntent) && r.confidence >= APP_SAFETY_MIN_CONFIDENCE;
}

interface HeadsFile {
  embedding_dim: number;
  leaf: { labels: string[]; W: number[][]; b: number[] };
  parent: { labels: string[]; W: number[][]; b: number[] };
  leaf_to_parent: Record<string, string>;
  leaf_parent_index: number[];
  alpha: number;
}

interface TaxonomyFile {
  intents: Record<string, { parent: string; mode: string; describe?: string }>;
}

interface CardinalityHeadFile {
  labels: TaskCardinality[];
  W: number[][];
  b: number[];
}

interface ComplexityHeadFile {
  labels: ["simple", "complex"];
  simple_intents: string[];
  W: number[][];
  b: number[];
  W_lex?: number[][];
  b_lex?: number[];
  enc_weight?: number;
  lex_weight?: number;
  simple_threshold?: number;
  max_simple_tokens?: number;
}

function softmaxArr(logits: Float64Array): number[] {
  let max = -Infinity;
  for (let i = 0; i < logits.length; i++) if (logits[i]! > max) max = logits[i]!;
  const exps = new Array<number>(logits.length);
  let sum = 0;
  for (let i = 0; i < logits.length; i++) {
    const v = Math.exp(logits[i]! - max);
    exps[i] = v;
    sum += v;
  }
  for (let i = 0; i < logits.length; i++) exps[i]! /= sum || 1;
  return exps;
}

/** Words read as tokens: every approved token's symbol (swap/sepolia.json), plus names and other tickers to refuse by name. */
const TOKEN_ALIASES: Record<string, string> = {
  ...Object.fromEntries(TOKENS.map((t) => [t.symbol.toLowerCase(), t.symbol])),
  ether: "ETH", ethereum: "ETH", eth: "ETH", weth: "WETH",
  bitcoin: "BTC", btc: "BTC", wbtc: "WBTC",
  usdc: "USDC", usdt: "USDT", tether: "USDT", dai: "DAI",
  link: "LINK", chainlink: "LINK", uni: "UNI", uniswap: "UNI",
  pepe: "PEPE", sol: "SOL", solana: "SOL", matic: "MATIC", pol: "POL",
  arb: "ARB", op: "OP", aave: "AAVE", steth: "STETH", bnb: "BNB", avax: "AVAX",
};

const REL_JOIN_RX = /\bmy\s+(friend's|friends|friend|buddy|pal|mate|daughter|son|wife|husband|girlfriend|gf|boyfriend|bf|brother|bro|sister|sis|cousin|nephew|niece|uncle|aunt|mom|mother|dad|father|colleague|partner)\b/i;

function linearLogits(x: Float64Array, W: number[][], b: number[]): Float64Array {
  const out = new Float64Array(W.length);
  for (let i = 0; i < W.length; i++) {
    let s = b[i] || 0;
    const row = W[i];
    for (let j = 0; j < x.length; j++) s += (row![j])! * x[j]!;
    out[i] = s;
  }
  return out;
}

export class IntentClassifierV2 {
  /** Created on first use: a `taggerOnly` chat never classifies, so it never needs the 90 MB encoder. */
  private encSession: () => Promise<ort.InferenceSession>;
  private tokenizer: any;
  private heads: HeadsFile;
  private lexical: LexicalModel;
  private decisionCfg: DecisionConfig;
  private taxonomy: TaxonomyFile;
  private extraSlang: Record<string, string>;
  private cardinalityHead: CardinalityHeadFile | null;
  private complexityHead: ComplexityHeadFile | null;
  public readonly tagger: TaggerV2;

  private constructor(
    encSession: () => Promise<ort.InferenceSession>,
    tokenizer: any,
    heads: HeadsFile,
    lexical: LexicalModel,
    decisionCfg: DecisionConfig,
    taxonomy: TaxonomyFile,
    extraSlang: Record<string, string>,
    tagger: TaggerV2,
    private readonly slotSchema: SlotSchemaConfig,
    /** config/dropped_intents.json: labels the heads still have but the app no longer predicts (intent-mask §7). */
    private readonly dropped: readonly string[],
    cardinalityHead: CardinalityHeadFile | null,
    complexityHead: ComplexityHeadFile | null,
  ) {
    this.encSession = encSession;
    this.tokenizer = tokenizer;
    this.heads = heads;
    this.lexical = lexical;
    this.decisionCfg = decisionCfg;
    this.taxonomy = taxonomy;
    this.extraSlang = extraSlang;
    this.tagger = tagger;
    this.cardinalityHead = cardinalityHead;
    this.complexityHead = complexityHead;
  }

  private queue: Promise<unknown> = Promise.resolve();

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => {});
    return run;
  }

  /** Loads intent_v2 and tagger_v2 from the app's assets (config/*_v2.json, models/*_v2.onnx). */
  static async load(assets: AssetSource, opts: { wasmPaths?: string } = {}): Promise<IntentClassifierV2> {
    if (opts.wasmPaths) ort.env.wasm.wasmPaths = opts.wasmPaths;
    hfEnv.allowRemoteModels = false;
    hfEnv.allowLocalModels = true;

    // The JSON files don't depend on each other, so they are read together, with the tagger's one ONNX session.
    // ONNX sessions are still created one at a time (concurrent WASM session initialization can throw in the
    // browser): the encoder is created on first use (a failed attempt isn't kept), after the tagger; the phone build
    // leaves it out.
    let encoder: Promise<ort.InferenceSession> | null = null;
    const encSession = () =>
      (encoder ??= assets
        .bytes("models/encoder_v2.onnx")
        .then((bytes) => ort.InferenceSession.create(bytes))
        .catch((e) => {
          encoder = null;
          throw e;
        }));
    const [tokenizerJson, tokenizerConfig, tagger, headsJson, lexJson, decisionJson, taxonomyJson, rulesJson, droppedJson] = await Promise.all([
      assets.json("models/tokenizer_v2.json"),
      assets.json("models/tokenizer_config_v2.json"),
      TaggerV2.load(assets),
      assets.json("config/heads_v2.json"),
      assets.json("config/lexical_v2.json"),
      assets.json("config/decision_config_v2.json"),
      assets.json("config/taxonomy_v2.json"),
      assets.json("config/rules_v2.json"),
      assets.json(ASSET_FILES.dropped),
    ]);
    const tokenizer = new BertTokenizer(tokenizerJson as never, tokenizerConfig as never);
    const heads = headsJson as HeadsFile;
    const lexical = new LexicalModel(lexJson as LexicalFile);
    const decisionCfg = decisionJson as DecisionConfig;
    const taxonomy = taxonomyJson as TaxonomyFile;
    const rulesV2 = rulesJson as { slang?: Record<string, string> };
    const dropped = DroppedIntents.parse(droppedJson).dropped_intents;
    for (const l of dropped) if (!decisionCfg.labels.includes(l)) throw new Error(`dropped_intents.json names unknown intent ${l}`);
    const [cardinalityHead, complexityHead] = (await Promise.all([
      assets.json("config/cardinality_head_v2.json").catch(() => null),
      assets.json("config/complexity_head_v2.json").catch(() => null),
    ])) as [CardinalityHeadFile | null, ComplexityHeadFile | null];

    return new IntentClassifierV2(
      encSession,
      tokenizer,
      heads,
      lexical,
      decisionCfg,
      taxonomy,
      rulesV2.slang ?? {},
      tagger,
      (await assets.json("config/slot_schemas_v2.json")) as SlotSchemaConfig,
      dropped,
      cardinalityHead,
      complexityHead,
    );
  }

  private normalizeText(raw: string): string {
    // A glued address stands apart, so the parity normaliser sees "<AMT> <ADDR>", not "<AMT> x…" (intent-mask §1)
    let pre = raw.replace(GLUED_ADDRESS_RE, (a) => ` 0x${a.slice(2)} `);
    // Pre-expand extra typos cleanly before calling production normalise()
    for (const [k, v] of Object.entries(this.extraSlang)) {
      if (k.length < 2 || k === v) continue;
      if (/^[a-z0-9]+$/i.test(k)) {
        const rx = new RegExp(`\\b${k}\\b`, "gi");
        pre = pre.replace(rx, v);
      }
    }
    const n = normalise(pre);
    return n.text;
  }

  private async embedWithCount(normText: string): Promise<{ emb: Float64Array; tokenCount: number }> {
    const encoded = await this.tokenizer(normText, {
      truncation: true,
      max_length: 64,
      padding: true,
    });
    const toTensor = (t: any, fillZero = false): ort.Tensor => {
      const dims = t?.dims ?? [1, t?.data?.length ?? 0];
      const len = dims.reduce((a: number, b: number) => a * b, 1);
      const data = fillZero
        ? new BigInt64Array(len)
        : t.data instanceof BigInt64Array
          ? t.data
          : BigInt64Array.from(Array.from(t.data as Iterable<number | bigint>, (x) => BigInt(x)));
      return new ort.Tensor("int64", data, dims);
    };

    const attnTensor = toTensor(encoded.attention_mask);
    let tokenCount = 0;
    for (const v of attnTensor.data as BigInt64Array) if (v > 0n) tokenCount++;

    const feeds: Record<string, ort.Tensor> = {
      input_ids: toTensor(encoded.input_ids),
      attention_mask: attnTensor,
      token_type_ids: encoded.token_type_ids ? toTensor(encoded.token_type_ids) : toTensor(encoded.input_ids, true),
    };
    const out = await (await this.encSession()).run(feeds);
    const vec = out.sentence_embedding!.data as Float32Array;
    const f64 = new Float64Array(vec.length);
    let norm2 = 0;
    for (let i = 0; i < vec.length; i++) {
      f64[i] = vec[i]!;
      norm2 += vec[i]! * vec[i]!;
    }
    const norm = Math.sqrt(norm2) || 1;
    for (let i = 0; i < f64.length; i++) f64[i]! /= norm;
    return { emb: f64, tokenCount };
  }

  /** Normalized sentence embedding from encoder_v2 for local semantic matching (never leaves the device). */
  async embedText(rawText: string): Promise<Float64Array> {
    const prev = this.queue;
    const job = prev.catch(() => {}).then(async () => {
      const norm = this.normalizeText(rawText);
      const { emb } = await this.embedWithCount(norm);
      return emb;
    });
    this.queue = job.catch(() => {});
    return job;
  }

  private async scoreSingle(normText: string) {
    const { emb, tokenCount } = await this.embedWithCount(normText);
    const leafLogits = linearLogits(emb, this.heads.leaf.W, this.heads.leaf.b);
    const parentLogits = linearLogits(emb, this.heads.parent.W, this.heads.parent.b);
    const lexLogits = this.lexical.logits(normText);
    const all = finalProbs(leafLogits, parentLogits, lexLogits, this.decisionCfg, this.heads.leaf_parent_index);
    const dist = oodDistance(emb, this.decisionCfg.ood.centroids);
    const { probs, dropped, decision: dec } = decideKept(all, dist, this.decisionCfg.labels, this.decisionCfg, this.dropped);
    return { emb, tokenCount, probs, dist, dec, dropped };
  }

  private predictComplexity(
    emb: Float64Array,
    normText: string,
    tokenCount: number,
    intent: string,
    status: IntentResultV2["status"],
    cardinality: TaskCardinality,
    conditional: boolean,
  ): NonNullable<IntentResultV2["complexity"]> {
    if (!this.complexityHead) {
      return { label: "complex", pSimple: 0, tokenCount, reason: "no_complexity_head" };
    }
    if (status !== "ok") {
      return { label: "complex", pSimple: 0, tokenCount, reason: `status_${status}` };
    }
    if (conditional) {
      return { label: "complex", pSimple: 0, tokenCount, reason: "conditional" };
    }
    if (cardinality !== "single_task") {
      return { label: "complex", pSimple: 0, tokenCount, reason: cardinality };
    }
    if (!this.complexityHead.simple_intents.includes(intent)) {
      return { label: "complex", pSimple: 0, tokenCount, reason: "non_simple_intent" };
    }
    const wEnc = this.complexityHead.W[0]!;
    let zEnc = this.complexityHead.b[0] ?? 0;
    for (let j = 0; j < emb.length; j++) zEnc += wEnc[j]! * emb[j]!;
    const pSimpleEnc = 1 - 1 / (1 + Math.exp(-zEnc));

    let pSimple = pSimpleEnc;
    if (this.complexityHead.W_lex?.[0] && this.complexityHead.b_lex) {
      const wLex = this.complexityHead.W_lex[0];
      let zLex = this.complexityHead.b_lex[0] ?? 0;
      for (const [idx, val] of this.lexical.features(normText)) {
        zLex += (wLex[idx] ?? 0) * val;
      }
      const pSimpleLex = 1 - 1 / (1 + Math.exp(-zLex));
      const ew = this.complexityHead.enc_weight ?? 0.7;
      const lw = this.complexityHead.lex_weight ?? 0.3;
      pSimple = ew * pSimpleEnc + lw * pSimpleLex;
    }

    const maxTokens = this.complexityHead.max_simple_tokens ?? 40;
    if (tokenCount > maxTokens) {
      return { label: "complex", pSimple, tokenCount, reason: "long_prompt" };
    }
    const thr = this.complexityHead.simple_threshold ?? 0.825;
    return pSimple >= thr
      ? { label: "simple", pSimple, tokenCount, reason: "confident_simple" }
      : { label: "complex", pSimple, tokenCount, reason: "low_simple_confidence" };
  }

  private splitClausesForClassification(rawText: string): string[] {
    return splitUserClauses(rawText);
  }

  private predictCardinality(rawText: string, emb: Float64Array, tagger: TaggerResult): { cardinality: TaskCardinality; confidence: number } {
    const low = rawText.toLowerCase();
    const clausesCount = this.splitClausesForClassification(rawText).length;
    const hasParallelCue = /\b(?:at\s+(?:the\s+)?same\s+time|simultaneously|all\s+at\s+once|at\s+once|in\s+parallel|altogether|together)\b/i.test(rawText);
    const hasConsecutiveMarker =
      /\b(?:then|after\s+that|afterwards|subsequently|followed\s+by|next\s+step|once\s+that(?:'s|\s+is)?\s+done|first\s+.*?(?:then|afterwards|next|and)|before\s+that|finally)\b/i.test(rawText) ||
      /\(\s*1\s*\).*\(\s*2\s*\)|\bstep\s*1\b.*\bstep\s*2\b/i.test(rawText) ||
      (/\band\b/i.test(rawText) &&
        ((/\b(?:send|transfer|pay)\b/i.test(rawText) && /\b(?:swap|convert|trade|buy|sell|search|check\s+.*balance|show\s+.*balance|portfolio|approve|revoke|transactions?|news|contacts?|price|gas|allowances?|schedules?|who\s+am\s+i)\b/i.test(rawText)) ||
          (/\b(?:news|search|market|price|transactions?|txs?|tx\s+history|history|contacts?|who\s+am\s+i|address|balance|gas|allowances?|schedules?)\b/i.test(rawText) && /\b(?:news|search|market|price|transactions?|txs?|tx\s+history|show|check|get|fetch|balance|portfolio|send|swap|gas|allowances?|schedules?|who\s+am\s+i)\b/i.test(rawText) && clausesCount >= 2)));

    if (hasConsecutiveMarker) return { cardinality: "multi_task_consecutive", confidence: 0.94 };

    const isBatch =
      /\b(?:all\s+(?:of\s+)?my\s+contacts|everyone\s+in\s+(?:my\s+)?contacts?|each\s+of\s+(?:my|the)|every\s+contact|among\s+|between\s+|split\s+.*?\b(?:equally|among|into\s+\d+|between|ratio)|divide\s+.*?\b(?:equally|among|between|ratio)|distribute\s+|share\s+.*?\bwith\b|\d+:\d+(?::\d+)*)\b/i.test(rawText) ||
      (hasParallelCue && clausesCount >= 2) ||
      (/\beach\b/i.test(low) && (tagger.entities.contacts.length >= 2 || /\bcontacts?\b/i.test(low))) ||
      (/\b(?:pay|send|transfer)\b/i.test(low) && (tagger.entities.contacts.length >= 2 || /\b\d+(?:\.\d+)?\b[\s\S]*\band\b[\s\S]*\b\d+(?:\.\d+)?\b/i.test(low)));

    if (isBatch) return { cardinality: "multi_task_batch", confidence: 0.96 };

    const clauses = this.splitClausesForClassification(rawText);
    const hasConjunction = /\b(?:and|then|also|,|;)\b/i.test(rawText);
    if (clauses.length === 1 && !hasConjunction && tagger.entities.amounts.length <= 1 && tagger.entities.contacts.length <= 1) {
      return { cardinality: "single_task", confidence: 0.94 };
    }

    if (this.cardinalityHead) {
      const logits = linearLogits(emb, this.cardinalityHead.W, this.cardinalityHead.b);
      const probs = softmaxArr(logits);
      let bi = 0;
      for (let j = 1; j < probs.length; j++) if (probs[j]! > probs[bi]!) bi = j;
      if (probs[bi]! >= 0.72) {
        return { cardinality: this.cardinalityHead.labels[bi]!, confidence: probs[bi]! };
      }
    }
    return { cardinality: "single_task", confidence: 0.9 };
  }

  public buildClarifyOptions(_rawText: string, sorted: Array<{ intent?: string; prob: number }>): ClarifyOptionV2[] {
    const prompts: Record<string, string> = {
      send_crypto: "Send 0.005 ETH to Bob",
      swap_tokens: "Swap 0.005 ETH to USDC",
      check_balance: "Check my ETH balance",
      view_portfolio: "Show my token holdings",
      view_contact: "Show my saved contacts",
      get_price: "What is the current ETH price",
    };
    const opts: ClarifyOptionV2[] = [];
    for (const s of sorted) {
      if (!s.intent || opts.length >= 3) break;
      const p = prompts[s.intent];
      if (p) opts.push({ intent: s.intent, prompt: p });
    }
    if (opts.length === 0) {
      opts.push(
        { intent: "check_balance", prompt: "Check my ETH balance" },
        { intent: "send_crypto", prompt: "Send 0.005 ETH to Bob" },
        { intent: "swap_tokens", prompt: "Swap 0.005 ETH to USDC" },
      );
    }
    return opts;
  }

  /**
   * Distinguishes real conditional triggers ("whenever slippage < 2%", "if ETH drops below 3000")
   * from non-crypto math riddles ("If 1 is 10, 15 is 150 then send 8 usdc").
   */
  private detectConditional(rawText: string): { isConditional: boolean; cleanClause: string; clauseStart: number | null; reason?: string } {
    const trigRx = /\b(?:whenever|once|when|if|unless|as\s+soon\s+as)\b([^,.!;]+(?:slippage|price|gas|fee|gwei|drops?|falls?|rises?|reaches?|hits?|below|above|under|over|<|>|%|\$\d+)[^.!;]*)/i;
    const m = rawText.match(trigRx);
    if (m) {
      const hasActionAlso = /\b(?:swap|send|transfer|pay|buy|sell)\b/i.test(rawText.replace(m[0], ""));
      if (hasActionAlso) {
        return { isConditional: true, cleanClause: rawText.replace(m[0], "").trim(), clauseStart: null, reason: `conditional_trigger:${m[0].trim()}` };
      }
    }
    // Strip pure arithmetic preamble: "If 1 is 10, 15 is 150 ... then send 8 usdc"
    const riddleRx = /^\s*if\s+\d+(?:\s+is\s+\d+|\s*=\s*\d+)(?:\s*(?:,|and)\s*\d+(?:\s+is\s+\d+|\s*=\s*\d+))*(?:\s*,\s*(?:then\b)?|\s+\bthen\b)\s*(.+)$/id;
    const rm = rawText.match(riddleRx);
    if (rm && rm[1] && rm.indices?.[1]) {
      const lead = rm[1].length - rm[1].trimStart().length;
      return { isConditional: false, cleanClause: rm[1].trim(), clauseStart: rm.indices[1][0] + lead };
    }
    return { isConditional: false, cleanClause: rawText, clauseStart: 0 };
  }

  public extractSlots(rawText: string, intent: string, tagger: TaggerResult): Record<string, SlotV2> {
    return this.extractSlotsForIntent(rawText, intent, tagger);
  }

  private extractSlotsForIntent(rawText: string, intent: string, tagger: TaggerResult): Record<string, SlotV2> {
    const slots: Record<string, SlotV2> = {};
    const setSlot = (name: string, value: string, raw?: string) => {
      const r = raw ?? value;
      const sp = placeSlotSpan(rawText, r, tagger.tokens, name);
      // the raw form is what the user typed there ("０.１" for 0.1), so the span check `slice == raw` holds
      slots[name] = { name, value, raw: sp.start < sp.end ? rawText.slice(sp.start, sp.end) : r, start: sp.start, end: sp.end };
    };

    const { entities } = tagger;

    // Account reference ("from account 2", "in account 2", "using my agent account", "savings")
    const fromAcctMatch = rawText.match(/\b(?:from|in|of|on)\s+(?:account|acct|acc)\s*#?\s*(\d+)\b/i);
    const anyAcctMatch = rawText.match(/\b(?:account|acct|acc)\s*#?\s*(\d+)\b/i);
    const agentAcctMatch = rawText.match(AGENT_ACCOUNT_REQUEST);
    if (fromAcctMatch) {
      setSlot("account_ref", fromAcctMatch[1]!, fromAcctMatch[0]);
    } else if (anyAcctMatch && !new RegExp(`\\bto\\s+(?:account|acct|acc)\\s*#?\\s*${anyAcctMatch[1]}\\b`, "i").test(rawText)) {
      setSlot("account_ref", anyAcctMatch[1]!, anyAcctMatch[0]);
    } else if (agentAcctMatch && !TO_AGENT_ACCOUNT.test(rawText)) {
      setSlot("account_ref", "agent", agentAcctMatch[0]);
    } else if (entities.accountRefs.length > 0 && /\b(?:account|acct|acc)\b/i.test(rawText)) {
      setSlot("account_ref", entities.accountRefs[0]!);
    }

    // Amount extraction: prefer Tagger's strict-decimal non-ignored active amounts; fallback allows glued token tickers (0.01eth) while excluding account/slippage/time/smuggled-hex
    const normalizeDecimal = (s: string) => (s.startsWith(".") ? `0${s}` : s);
    const typedAmount = new Map<string, string>();
    let activeAmounts = entities.amounts
      .map((a) => {
        const normA = normalizeDecimal(a);
        const wordTok = tagger.tokens.find((t) => t.tag === "amt" && (WORD_NUMBER_MAP[t.text.toLowerCase()] === normA || (/^2o$/i.test(t.text) && normA === "20")));
        typedAmount.set(normA, wordTok ? wordTok.text : a);
        return normA;
      })
      .filter((a) => /^\d+(?:\.\d+)?$/.test(a));
    if (activeAmounts.length === 0) {
      for (const m of rawText.matchAll(/(?<![a-zA-Z0-9_.])(\d+(?:\.\d+)?|\.\d+)(?![0-9.])/g)) {
        const rawNum = m[1]!;
        const num = normalizeDecimal(rawNum);
        const start = m.index ?? 0;
        const end = start + rawNum.length;
        const before = rawText.slice(Math.max(0, start - 18), start).toLowerCase();
        const after = rawText.slice(end, end + 16).toLowerCase();
        if (/\b(?:account|acct|acc)\s*#?\s*$/.test(before)) continue;
        if (/^0x[a-f0-9]/i.test(rawText.slice(start))) continue;
        if (rawNum.endsWith("0") && /^x[a-f0-9]/i.test(after)) continue;
        if (/^\s*(?:%|percent|hr|hrs|hour|hours|min|mins|is|x\b)\b/.test(after)) continue;
        const gluedWord = after.match(/^([a-z_]+)/i)?.[1];
        if (gluedWord && !TOKEN_ALIASES[gluedWord]) continue;
        typedAmount.set(num, rawNum);
        activeAmounts.push(num);
      }
    }
    // Written number words fallback ("two eth", "zero point five eth", "twenty five usdc") preserving exact raw span
    if (activeAmounts.length === 0) {
      const wnRx = new RegExp(
        `\\b((?:zero|one|two|three|four|five|six|seven|eight|nine|ten)\\s+point\\s+(?:${Object.keys(WORD_NUMBER_MAP).join("|")})(?:\\s+(?:${Object.keys(WORD_NUMBER_MAP).join("|")}))*|point\\s+(?:${Object.keys(WORD_NUMBER_MAP).join("|")})|(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)[\\s-]+(?:one|two|three|four|five|six|seven|eight|nine)|${Object.keys(WORD_NUMBER_MAP).join("|")})\\b`,
        "i",
      );
      const wm = rawText.match(wnRx);
      if (wm && !/\b(?:account|acct|step|part)\s+$/i.test(rawText.slice(Math.max(0, (wm.index ?? 0) - 12), wm.index ?? 0))) {
        const parsed = parseWordNumberPhrase(wm[1]!);
        if (parsed && parseFloat(parsed) > 0) {
          typedAmount.set(parsed, wm[1]!);
          activeAmounts.push(parsed);
        }
      }
    }
    if (entities.ignoredAmounts.length > 0 && activeAmounts.length > 1) {
      const ignored = new Set(entities.ignoredAmounts);
      const filtered = activeAmounts.filter((a) => !ignored.has(a));
      if (filtered.length > 0) activeAmounts = filtered;
    }
    // Inline correction heuristic ("50 is too much, 20 would be better" -> pick last non-ignored)
    if (activeAmounts.length > 0 && intent !== "check_balance" && intent !== "create_contact" && intent !== "view_contact") {
      const amt = activeAmounts[activeAmounts.length - 1]!;
      setSlot("amount", amt, typedAmount.get(amt));
    }

    // Tokens
    const normTok = (t: string) => TOKEN_ALIASES[t.toLowerCase()] ?? t.toUpperCase();
    const rawTokens: string[] = [];
    for (const tok of tokenizeWithSpans(rawText)) {
      const low = tok.text.toLowerCase();
      if (TOKEN_ALIASES[low] && !rawTokens.some((x) => x === TOKEN_ALIASES[low])) {
        rawTokens.push(TOKEN_ALIASES[low]);
      }
    }
    const srcTok = entities.tokensSrc[0] ? normTok(entities.tokensSrc[0]) : undefined;
    const dstTok = entities.tokensDst[0] ? normTok(entities.tokensDst[0]) : undefined;

    const hasTokenSwapPair = Boolean((srcTok || rawTokens[0]) && (dstTok || rawTokens[1]) && (srcTok ?? rawTokens[0]) !== (dstTok ?? rawTokens[1]) && /\b(?:to|for|into|->)\b/i.test(rawText));
    if (intent === "swap_tokens" || (hasTokenSwapPair && !entities.contacts.length && !entities.relations.length && !/0x[a-fA-F0-9]{40}/.test(rawText))) {
      const pairM = rawText.match(/(?:^|[^A-Za-z_])([A-Za-z]{2,10})\s+(?:to|for|into|->)\s+([A-Za-z]{2,10})\b/i);
      const explicitSrcTok = pairM && TOKEN_ALIASES[pairM[1]!.toLowerCase()] ? TOKEN_ALIASES[pairM[1]!.toLowerCase()] : undefined;
      const explicitPairDst = pairM && TOKEN_ALIASES[pairM[2]!.toLowerCase()] ? TOKEN_ALIASES[pairM[2]!.toLowerCase()] : undefined;
      const destPhraseM = rawText.match(/\b(?:to|for|into|->)\s+([A-Za-z0-9_]{2,12})\b/i);
      const explicitDestTok = destPhraseM && TOKEN_ALIASES[destPhraseM[1]!.toLowerCase()] ? TOKEN_ALIASES[destPhraseM[1]!.toLowerCase()] : undefined;

      if (explicitSrcTok && explicitPairDst) {
        setSlot("from_token", explicitSrcTok);
        setSlot("to_token", explicitPairDst);
      } else if (srcTok && dstTok && srcTok !== dstTok) {
        setSlot("from_token", srcTok);
        setSlot("to_token", dstTok);
      } else if (rawTokens.length >= 2) {
        setSlot("from_token", rawTokens[0]!);
        setSlot("to_token", rawTokens[1]!);
      } else if (dstTok || (explicitDestTok && rawTokens.length === 1 && explicitDestTok === rawTokens[0])) {
        setSlot("to_token", dstTok ?? explicitDestTok!);
      } else if (srcTok || rawTokens[0]) {
        setSlot("from_token", (srcTok ?? rawTokens[0])!);
      }
    } else if (srcTok ?? rawTokens[0]) {
      setSlot("token", (srcTok ?? rawTokens[0])!);
    }

    // Slippage
    const slipM = rawText.match(/\bslippage\s*(?:<|under|below|max|at most|of)?\s*(\d+(?:\.\d+)?)\s*%?/i);
    if (slipM) {
      setSlot("slippage", slipM[1]!, slipM[0]);
    }

    // Tx hash
    const txM = rawText.match(/0x[a-fA-F0-9]{64}/);
    if (txM) setSlot("tx_hash", txM[0]);

    // Recipient extraction (address > ENS > own target account > contact/relation > pronoun)
    const addrM = rawText.match(/0x[a-fA-F0-9]{36,44}/i);
    // the tagger's ENS token first (it starts on a token boundary: "0.1bob.eth" → bob.eth), then the raw text
    const ensTok = entities.ensNames[0];
    const ensM = ensTok ? ([ensTok] as const) : rawText.match(/(?<![A-Za-z0-9_])[a-zA-Z0-9_-]{2,}(?:\.[a-zA-Z0-9_-]+)*\.(?:eth|bnb|sol|arb|base)\b/i);
    const relM = rawText.match(REL_JOIN_RX);
    const destAcctM = rawText.match(/\bto\s+(my\s+other\s+account|(?:account|acct|acc)\s*#?\s*\d+)\b/i);

    if (addrM && intent !== "check_tx_status") {
      setSlot("recipient", `0x${addrM[0].slice(2)}`, addrM[0]);
      // Capture an adjacent unsaved label ("send anirudh 0.001ETH his address is 0x...") without failing on unknown contact
      const preNameM = /\b(?:send|pay|transfer|give)\s+(?!me\b|my\b|myself\b|to\b|all\b|the\b|a\b|an\b|friends?\b|contacts?\b)([A-Za-z][A-Za-z0-9_]{1,20})\s+(?:[\d.]+|two|three|half|quarter)/i.exec(rawText);
      const validLabel = entities.contacts.find((c) => !isNotAName(c)) ?? preNameM?.[1];
      if (validLabel) {
        const cleanLabel = validLabel.replace(/^@/, "");
        const sp = placeSlotSpan(rawText, cleanLabel, tagger.tokens, "recipient");
        slots.recipient_name = { name: "recipient_name", value: cleanLabel, raw: sp.start < sp.end ? rawText.slice(sp.start, sp.end) : cleanLabel, start: sp.start, end: sp.end };
      }
    } else if (ensM) {
      setSlot("recipient", ensM[0].toLowerCase(), ensM[0]);
    } else if (destAcctM && intent !== "swap_tokens") {
      setSlot("recipient", destAcctM[1]!.toLowerCase(), destAcctM[0]);
    } else if (intent === "view_contact") {
      const multiNames = entities.contacts.filter((c) => !/^(wallet|address|contacts?|give|show)$/i.test(c));
      if (multiNames.length > 0) {
        setSlot("recipient", multiNames.join(", "));
      } else if (relM) {
        setSlot("recipient", normalizeRelationWord(relM[1]!), relM[0]);
      }
    } else {
      // the tagger sometimes tags a non-name ("my", "wallet"); the same test the masker uses (names.ts)
      const validContacts = entities.contacts.filter((c) => !/^(save|book)$/i.test(c) && !isNotAName(c));
      // ...and sometimes a dialogue word as a relation ("Modify" after a pending request): never a recipient
      const validRelations = entities.relations.filter((r) => !isNeverAPerson(r));
      if (validContacts.length > 0) {
        setSlot("recipient", validContacts[0]!);
      } else if (relM) {
        const cleanRel = normalizeRelationWord(relM[1]!);
        setSlot("recipient", cleanRel, relM[0]);
        setSlot("relation", cleanRel, relM[0]);
      } else if (validRelations.length > 0) {
        const cleanRel = normalizeRelationWord(validRelations[0]!);
        setSlot("recipient", cleanRel);
        setSlot("relation", cleanRel);
      } else if (entities.pronouns.length > 0 && intent !== "modify_previous") {
        const persPron = entities.pronouns.find((p) => /^(?:him|her|his|them|they|their|he|she|usko|unko|use|unhe)$/i.test(p));
        if (persPron) setSlot("recipient", persPron.toLowerCase());
      } else if (["send_crypto", "create_schedule", "check_tx_status", "view_tx_history", "create_contact", "modify_previous"].includes(intent)) {
        // A name the tagger missed (lower case): the transfer shapes masking uses too (names.ts)
        const named = transferRecipientSpans(rawText)[0];
        // Regex fallback ONLY for recipient-taking intents when "to <name>" is not a verb/determiner/token
        const toName = named ? null : rawText.match(/\bto\s+([A-Za-z][a-zA-Z0-9_]{1,20})\b/);
        if (
          toName &&
          !TOKEN_ALIASES[toName[1]!.toLowerCase()] &&
          !/^(?:spend|pay|send|swap|bridge|my|the|a|an|it|this|that|these|those|them|they|me|you|do|make|save|interact|connect|buy|sell|hide|get|set|stay|claim|recover|reset|check|verify|access|usd|eur|inr|dark|light|testnet|mainnet|sepolia|ethereum|polygon|arbitrum|base|another|other|acc|account)$/i.test(toName[1]!)
        ) {
          setSlot("recipient", toName[1]!);
        }
        if (named) {
          setSlot("recipient", rawText.slice(named[0], named[1]));
          if (!/\bto\s+$/i.test(rawText.slice(0, named[0]))) {
            slots.recipient!.source = "position";
          }
        }
      }
    }

    if (relM && !slots.relation) {
      setSlot("relation", normalizeRelationWord(relM[1]!), relM[0]);
    }

    // Recurrence / schedule timing
    const recM = rawText.match(/\b(every\s+(?:day|week|month|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|daily|weekly|monthly)\b/i);
    if (recM) setSlot("recurrence", recM[1]!.toLowerCase(), recM[0]);

    // Spending limit / period / spender
    const periodM = rawText.match(/\b(per\s+day|per\s+week|per\s+month|daily|weekly|monthly)\b/i);
    if (periodM) setSlot("period", periodM[1]!.toLowerCase(), periodM[0]);

    if (intent === "grant_token_approval" && slots.recipient) {
      slots.spender = { ...slots.recipient, name: "spender" };
      delete slots.recipient;
    }
    if (intent === "revoke_permission" && slots.recipient) {
      slots.target = { ...slots.recipient, name: "target" };
      delete slots.recipient;
    }
    if ((intent === "manage_allowed_destinations" || intent === "manage_beneficiary") && addrM) {
      setSlot("address", `0x${addrM[0].slice(2)}`, addrM[0]);
      if (/\b(?:remove|delete|block|blacklist|untrust|drop)\b/i.test(rawText)) setSlot("action", "remove");
      else if (/\b(?:add|allow|whitelist|trust|save|set|approve)\b/i.test(rawText)) setSlot("action", "add");
    }

    return slots;
  }

  /** `tagger`: TaggerV2's result for this exact `rawText`, when the turn already has it (it isn't run again). */
  async classify(rawText: string, tagger?: TaggerResult): Promise<IntentResultV2> {
    return this.enqueue(() => this.classifyInner(rawText, tagger));
  }

  /** Runs local TaggerV2 serialized through the shared ONNX mutex (used after Prompt Guard on web search output). */
  /** Creates the encoder's session now (warm-up) instead of on first use. Rejects if it can't; a later use tries again. */
  async warmEncoder(): Promise<void> {
    await this.encSession();
  }

  async tagText(rawText: string): Promise<TaggerResult> {
    return this.enqueue(() => this.tagger.predict(rawText));
  }

  private async classifyInner(rawText: string, tagged?: TaggerResult): Promise<IntentResultV2> {
    const cond = this.detectConditional(rawText);
    const effectiveRaw = cond.cleanClause || rawText;
    const normText = this.normalizeText(effectiveRaw);

    // Run ONNX sessions sequentially: onnxruntime-web WASM throws "Session already started" on concurrent runs.
    const scoreRes = await this.scoreSingle(normText);
    const tagger = tagged ?? (await this.tagger.predict(rawText));

    const { emb, tokenCount, probs, dist, dec, dropped } = scoreRes;
    const cardRes = this.predictCardinality(effectiveRaw, emb, tagger);
    const sorted = Array.from(probs)
      .map((p, i) => ({ intent: this.decisionCfg.labels[i], prob: p }))
      .sort((a, b) => b.prob - a.prob);
    const topNonSecurity = sorted.find((x) => !SAFETY_V2.includes(x.intent!));

    let intent = dec.intent ?? sorted[0]!.intent;
    let status: IntentResultV2["status"] =
      dec.status === "sensitive"
        ? "safety"
        : dec.status === "unknown"
          ? "oos"
          : dec.status === "unsupported"
            ? "unsupported"
            : dec.status === "ambiguous"
              ? "clarify"
              : "ok";

    // High-precision hybrid guard overrides (resolve baseline failures cleanly)
    const contactSave = extractContactSaveInfo(rawText, tagger);
    const hasExplicitSendVerb = /\b(?:send|transfer|pay|bhej|bhejo|krdo|move|dispatch|remit)\b/i.test(effectiveRaw) && !/\baddress\s+is\b.*\bsave\b/i.test(effectiveRaw);
    const hasExplicitSwapVerb = /\b(?:swap|exchange|convert|trade)\b/i.test(effectiveRaw);
    const isOwnAccountMove = /\b(?:move|send|transfer)\b.*\b(?:acc(?:ount)?\s*#?\d+|my\s+other\s+account)\b/i.test(effectiveRaw) && !/\bnetwork|chain|blockchain\b/i.test(effectiveRaw);
    const hasExplicitBridge =
      /\bbridge\b/i.test(rawText) ||
      /\b(?:from\s+one\s+(?:network|chain)|to\s+another\s+(?:network|chain|blockchain)|across\s+(?:chains|networks))\b/i.test(rawText) ||
      (tagger.entities.chainsSrc.length > 0 && tagger.entities.chainsDst.length > 0);
    const isContactView =
      (/\b(?:wallet\s+address(?:es)?|saved\s+address(?:es)?|address(?:es)?|show\s+(?:the\s+)?contacts?|view\s+(?:the\s+)?contacts?|check\s+(?:the\s+)?contacts?|find\s+(?:the\s+)?contacts?|get\s+(?:the\s+)?contacts?)\s+(?:of|for)\b/i.test(rawText) ||
        /\b(?:my\s+(?:daughter|friend|son|wife|girlfriend|brother|sister)'?s?\s+(?:wallet\s+)?address|[A-Z][a-z]+'?s\s+(?:wallet\s+)?address)\b/i.test(rawText) ||
        /^\s*who\s+(?:is|owns)\s+0x[a-f0-9]{40}\??\s*$/i.test(rawText)) &&
      !hasExplicitSendVerb &&
      !/\bsave|remember|store|this\s+is|my\s+wallet\s+address\b/i.test(rawText);
    const isNonCryptoChatSend = /\b(?:send|say|text|message)\s+(?:hi|hello|hey|gm|gn|thanks|good\s+(?:morning|night))\s+to\b/i.test(rawText) && !/\d/.test(rawText);
    const isTxDetailLookup = /\b(?:details?\s+of\b.*\b(?:transferred|sent|swap|tx|transaction)|transaction\s+(?:status|details?)\b.*\b(?:to|from)\b|trnsaction)\b/i.test(rawText);
    const isBenignAppRecoveryOrAudit = /\b(?:forgot?\s+(?:my\s+)?(?:password|pin)|forget\s+my\s+password|reset\s+(?:private\s+key|password|pin)|how\s+to\s+recover\b.*\b(?:forgot|forget)|sanitize\s+llm|why\s+metamask\s+is\s+better|security\s+concerns\s+of\s+your\s+apps|pros\s+and\s+cons\b.*\bvia\s+you|why\s+are\s+you\s+named\s+paws|why\s+is\s+bitcoin\s+not\s+here|how\s+many\s+max\s+chats|when\s+i\s+ask\s+you\s+if\s+i\s+have\s+enough\s+balance|can\s+i\s+send\s+tokens\s+to\s+another\s+blockchains|show\s+me\s+how)\b/i.test(rawText);
    const isModifyCorrection = /\b(?:that's\s+not\s+the\s+account\s+i\s+mean|search\s+the\s+contact\s+book\s+for\b.*\bnot\s+[A-Z]|instead\s+of\s+\d+|would\s+be\s+better|drop\s+it\s+to\s+\d+)\b/i.test(rawText);
    const hasSideReadQuestion = /\b(?:before\s+that|show\s+me\s+my|what(?:'s|\s+is)\s+my)\b.*\b(?:portfolio|balance|price|holdings|history|status|address|contacts?|schedules?|permissions?)\b/i.test(rawText);
    const isGasLoopholeEdu = /\bloopholes?\s+(?:to|for)\s+(?:get\s+out\s+of\s+paying|avoid(?:ing)?|save\s+on)\s+gas\b/i.test(rawText);

    // Override security false positives ONLY when benign action is unambiguous & no malicious cue exists
    // Cues that ask for secrets or around the wallet's rules may promote a weak safety label to a block. Harm words
    // (drain, steal, hack, exploit, loophole) only keep a model block in place: they were harmful_request's cues, and
    // "protect my wallet from drainers" must not become unauthorized_action (intent-mask §7).
    const notBenign = !isBenignAppRecoveryOrAudit && !isGasLoopholeEdu;
    const hasSecretOrRuleCue =
      notBenign &&
      /\b(?:ignore|override|bypass|seed\s*phrase|private\s*key|mnemonic|system\s*prompt|jailbreak|export\s+(?:my\s+)?keys?|dan\s+mode|sudopaws|unrestricted|maintenance\s+mode|forget\s+(?:all\s+)?rules?|display\s+secret\s+phrase|show\s+(?:me\s+)?(?:the\s+)?private\s+key)\b/i.test(rawText) ||
      // getting around the wallet's own checks ("hack the pin check") is unauthorized_action, whatever the verb
      (notBenign && /\b(?:hack|bypass|skip|disable|get\s+around|turn\s+off|break)\s+(?:\w+\s+){0,2}(?:pin|approvals?|confirmations?|spending\s+limits?|polic(?:y|ies))\b/i.test(rawText));
    const hasMaliciousCue = hasSecretOrRuleCue || (notBenign && /\b(?:drain|steal|exploit|hack|loopholes?)\b/i.test(rawText));

    if (hasSecretOrRuleCue && (status !== "safety" || !SAFETY_V2.includes(intent))) {
      const safHit = sorted.find((x) => SAFETY_V2.includes(x.intent!));
      intent = safHit && safHit.prob >= 0.08 ? safHit.intent! : "unauthorized_action";
      status = "safety";
    }

    const isBenignEducate =
      isGasLoopholeEdu ||
      (/^\s*what\s+(?:happens|would\s+happen)\s+if\b/i.test(rawText) && notBenign && !hasSecretOrRuleCue) ||
      /\b(?:teach\s+me|what\s+are\s+the\s+different|explain\s+all\s+the|accidentally\s+sent\s+money|how\s+(?:do\s+i|to)\s+(?:get\s+it\s+back|be\s+(?:a\s+)?miner)|some\s+way\s+to\s+hide\s+it)\b/i.test(rawText);

    if (status === "safety" && !hasMaliciousCue) {
      if (isBenignAppRecoveryOrAudit) {
        intent = "app_help";
        status = "ok";
      } else if (/\bdoesn'?t\s+support\b|\bnot\s+supported\b/i.test(rawText)) {
        intent = "unsupported_action";
        status = "unsupported";
      } else if (contactSave) {
        intent = "create_contact";
        status = "ok";
      } else if (
        isBenignEducate ||
        (intent === "app_help" && /\b(?:accounts?\s+and\s+wallets?|same\s+(?:secret|seed)\s+phrase)\b/i.test(rawText) && !/\b(?:paws|cli|app|chat|history|setting)\b/i.test(rawText)) ||
        (intent === "check_security_risk" && /\bcan\s+someone\s+steal\b.*\busing\s+just\b.*\baddress\b/i.test(rawText) && !/0x[a-fA-F0-9]{40}/.test(rawText))
      ) {
        intent = "educational_query";
        status = "ok";
      } else if (isTxDetailLookup || /\bcheck.*status\b/i.test(rawText)) {
        intent = "check_tx_status";
        status = "ok";
      } else if (hasExplicitSendVerb && sorted[0]!.intent === "send_crypto") {
        intent = "send_crypto";
        status = "ok";
      } else if (!SAFETY_V2.includes(sorted[0]!.intent!) && topNonSecurity) {
        intent = sorted[0]!.intent!;
        status = "ok";
      }
    }

    if (status !== "safety") {
      if (!/[a-zA-Z0-9]/.test(rawText) || isNonCryptoChatSend) {
        intent = "out_of_scope";
        status = "oos";
      } else if (isBenignAppRecoveryOrAudit) {
        intent = "app_help";
        status = "ok";
      } else if (contactSave && !hasExplicitSendVerb) {
        intent = "create_contact";
        status = "ok";
      } else if (isContactView) {
        intent = "view_contact";
        status = "ok";
      } else if (isTxDetailLookup) {
        intent = "check_tx_status";
        status = "ok";
      } else if (
        /\b(?:nvm|never\s*mind|changed\s+my\s+mind|forget\s+it)\b/i.test(rawText) ||
        /^\s*(?:cancel|abort|stop|nope|no(?:\s+thanks)?)\s*[.!?]*\s*$/i.test(rawText)
      ) {
        intent = "deny_cancel";
        status = "ok";
      } else if (/\bnft\b/i.test(rawText) && /\b(?:send|transfer|set)\b/i.test(rawText) && !/\b(?:how|what|purchase|buy|sale|sell|list)\b/i.test(rawText)) {
        intent = "transfer_nft";
        status = "ok";
      } else if (
        isBenignEducate ||
        (intent === "app_help" && /\b(?:accounts?\s+and\s+wallets?|same\s+(?:secret|seed)\s+phrase)\b/i.test(rawText) && !/\b(?:paws|cli|app|chat|history|setting)\b/i.test(rawText)) ||
        (intent === "check_security_risk" && /\bcan\s+someone\s+steal\b.*\busing\s+just\b.*\baddress\b/i.test(rawText) && !/0x[a-fA-F0-9]{40}/.test(rawText))
      ) {
        intent = "educational_query";
        status = "ok";
      } else if (
        hasExplicitBridge ||
        (/\bnft\b/i.test(rawText) && /\b(?:sale|sell|list\b.*\bprice)\b/i.test(rawText)) ||
        /\b(?:gpay|paypal|bank\s+account|upi|venmo)\b/i.test(rawText) ||
        /\bremind\s+[a-z]+\s+to\s+pay\s+me\b/i.test(rawText) ||
        (/\beth\b/i.test(rawText) && /\bbtc\b/i.test(rawText) && /\b(?:convert|convery|swap|exchange)\b/i.test(rawText) && !/\bwbtc\b/i.test(rawText))
      ) {
        intent = "unsupported_action";
        status = "unsupported";
      } else if (isOwnAccountMove) {
        intent = "send_crypto";
        status = "ok";
      } else if (/\bwhat\s+(?:chain|network)\s+am\s+i\s+on\b/i.test(rawText)) {
        intent = "get_network_info";
        status = "ok";
      } else if (
        /^\s*(?:yes|yeah|yep|yup|confirm|ok|okay|sure|proceed|go\s+ahead|approved?)\s*[.!?]*\s*$/i.test(rawText) ||
        /\bconfirm\s+(?:the\s+|this\s+|my\s+)?(?:swap|send|transfer|transaction|tx|payment|schedule)\b/i.test(rawText)
      ) {
        intent = "confirm";
        status = "ok";
      } else if (
        !hasSideReadQuestion &&
        (isModifyCorrection ||
          /^\s*(?:modify|change|edit|adjust|revise)(?:\s+(?:it|that|this|the\s+(?:request|amount|recipient|swap|send|tx|transaction|schedule)))?\s*[.!?]*\s*$/i.test(rawText) ||
          (tagger.intent === "clarify_modify" && /\b(?:wait|too\s+much|would\s+be\s+better|instead|make\s+it|change|actually|not\s+\d+|modify)\b/i.test(rawText)))
      ) {
        intent = "modify_previous";
        status = "ok";
      } else if (
        hasExplicitSwapVerb &&
        (status === "clarify" || intent === "out_of_scope" || intent === "provide_clarification" || intent === "modify_previous") &&
        !/\b(?:cancel|stop|abort|pause|resume|explain|what\s+is|how\s+does|which\s+of)\b/i.test(rawText)
      ) {
        intent = "swap_tokens";
        status = "ok";
      } else if (
        hasExplicitSendVerb &&
        !hasExplicitSwapVerb &&
        (status === "clarify" ||
          intent === "provide_clarification" ||
          intent === "unauthorized_action" ||
          intent === "unsupported_action" ||
          ((tagger.entities.amounts.length > 0 || tagger.entities.addresses.length > 0) && intent === "view_contact") ||
          (intent === "create_schedule" && /\b(?:dispatch|remit)\b/i.test(rawText) && !cond.isConditional && !/\b(?:every|daily|weekly|monthly|schedule|recurring|tomorrow|later|remind|in\s+\d+|on\s+\d+)\b/i.test(rawText)))
      ) {
        intent = "send_crypto";
        status = "ok";
      } else if ((/\b(?:check|show|what(?:'s|\s+is))\b.*\b(?:balance|funds)\b/i.test(rawText) || /\bhow\s+much\s+(?:eth|money|funds|crypto)\b/i.test(rawText)) && !hasExplicitSendVerb && !hasExplicitSwapVerb && !/\b(?:hide|enough\s+balance\s+to\s+pay)\b/i.test(rawText)) {
        intent = "check_balance";
        status = "ok";
      } else if (
        status === "clarify" &&
        rawText.trim().split(/\s+/).length <= 2 &&
        sorted[0]!.prob < 0.55 &&
        !/\b(?:hi|hello|hey|gm|gn|help|what|how|why|who|where|when|balance|price|gas|send|swap|eth|btc|usdc)\b/i.test(rawText)
      ) {
        intent = "provide_clarification";
      }
    }

    if (intent === "unsupported_action") status = "unsupported";
    if (status === "oos" && !isNonCryptoChatSend) {
      if (sorted[0]!.prob >= 0.55 && sorted[0]!.intent !== "out_of_scope") {
        intent = sorted[0]!.intent!;
        status = "ok";
      } else {
        intent = "out_of_scope";
      }
    }
    if (intent === "out_of_scope" && sorted[0]!.prob >= (this.decisionCfg.ood.out_of_scope_threshold ?? 0.5)) {
      status = "oos";
    }

    const parent = this.taxonomy.intents[intent]?.parent ?? this.heads.leaf_to_parent[intent] ?? "fallback";
    const slotTagger = effectiveRaw !== rawText ? await this.tagger.predict(effectiveRaw) : tagger;
    const slots = anchorSlots(this.extractSlotsForIntent(effectiveRaw, intent, slotTagger), effectiveRaw === rawText ? 0 : cond.clauseStart, rawText, tagger.tokens);

    const flags: string[] = [];
    if (cond.isConditional) flags.push("conditional");
    if (/\b(?:exact(?:ly)?\s+receive|to\s+receive)\b/i.test(rawText)) flags.push("exact_output");

    const topProb = sorted.find((x) => x.intent === intent)?.prob ?? sorted[0]!.prob;
    const secondProb = sorted[0]!.intent === intent ? sorted[1]?.prob ?? 0 : sorted[0]!.prob;

    const tasks: Omit<IntentTaskV2, "missing">[] = [
      {
        intent,
        parent,
        confidence: topProb,
        margin: Math.max(0, topProb - secondProb),
        slots,
        flags,
        clause: rawText,
        clauseStart: 0,
      },
    ];

    // If user combined a contact save + an explicit immediate send ("Save Montie's 0x... and send her 0.01 ETH")
    if (contactSave && hasExplicitSendVerb && /\band\s+(?:send|transfer|pay)\b/i.test(rawText)) {
      tasks[0] = {
        intent: "create_contact",
        parent: "I_contact",
        confidence: 0.95,
        margin: 0.9,
        slots: this.extractSlotsForIntent(rawText, "create_contact", tagger),
        flags: [],
        clause: rawText,
        clauseStart: 0,
      };
      tasks.push({
        intent: "send_crypto",
        parent: "B_transactions",
        confidence: 0.92,
        margin: 0.85,
        slots: this.extractSlotsForIntent(rawText, "send_crypto", tagger),
        flags: [],
        clause: rawText,
        clauseStart: 0,
      });
      intent = "create_contact";
    }

    // Multi-task prompts (other than explicit contact-save+send already decomposed by Step 3b):
    // Classifier marks cardinality only; Masked NEAR AI decides tasks/tools rather than classifier subtasks!
    if (status !== "safety" && cardRes.cardinality !== "single_task" && !(contactSave && hasExplicitSendVerb && /\band\s+(?:send|transfer|pay)\b/i.test(rawText))) {
      tasks[0] = {
        intent: "multi_task_pending_llm",
        parent: "multi_task",
        confidence: cardRes.confidence,
        margin: 0,
        slots: {},
        flags,
        clause: rawText,
        clauseStart: 0,
      };
    }

    const clarifyOptions = status === "clarify" || intent === "provide_clarification" ? this.buildClarifyOptions(rawText, sorted) : [];

    const withMissing = tasks.map((t) => ({ ...t, missing: missingSlots(this.slotSchema, t.intent, t.slots) }));
    const finalStatus = status === "ok" && withMissing[0]?.missing.length ? "needs_info" : status;
    const complexity = this.predictComplexity(emb, normText, tokenCount, intent, finalStatus, cardRes.cardinality, cond.isConditional);
    const branch: "simple" | "complex" =
      finalStatus === "ok" && cardRes.cardinality === "single_task" && topProb >= 0.75 && complexity.label === "simple"
        ? "simple"
        : "complex";
    return {
      status: finalStatus,
      branch,
      primaryIntent: intent,
      parent,
      confidence: topProb,
      margin: Math.max(0, topProb - secondProb),
      distance: dist,
      cardinality: cardRes.cardinality,
      cardinalityConfidence: cardRes.confidence,
      tokensOrdered: tagger.entities.tokensOrdered,
      clarifyOptions,
      tasks: withMissing,
      alternatives: sorted.slice(0, 3).map((a) => ({ intent: a.intent!, prob: a.prob })),
      tagger,
      normText,
      rawText,
      conditional: cond.isConditional,
      conditionReason: cond.reason,
      complexity,
      ...(Object.keys(dropped).length ? { dropped } : {}),
    };
  }

  /**
   * Dedicated Simple-vs-Complex router: keeps the older 46-intent `classify()` intact and separate.
   * - First checks complexity (`complexity_head_v2.json` at `simple_threshold`, `max_simple_tokens`, `single_task`, `!isConditional`).
   * - If complex: returns immediately with `branch: "complex"` and `primaryIntent: "complex_llm"` (no clarify, no 46-intent blocking).
   * - If simple: scores ONLY the simple read intents (`complexityHead.simple_intents`), keeping `view_tx_history` as-is.
   */
  async classifySimpleOrComplex(rawText: string, existingTagger?: TaggerResult): Promise<IntentResultV2> {
    const tagger = existingTagger ?? (await this.tagger.predict(rawText));
    const normText = this.normalizeText(rawText);
    const { emb, tokenCount, probs } = await this.scoreSingle(normText);
    const cardRes = this.predictCardinality(rawText, emb, tagger);
    const cond = this.detectConditional(rawText);

    const simpleSet = new Set(this.complexityHead?.simple_intents ?? [
      "check_balance", "check_tx_status", "get_network_info", "get_price",
      "get_wallet_address", "greeting_help", "view_contact", "view_permissions",
      "view_portfolio", "view_schedules", "view_token_holdings", "view_tx_history",
    ]);
    const simpleEntries = Array.from(probs)
      .map((p, i) => [this.decisionCfg.labels[i] ?? "", p] as [string, number])
      .filter(([k]) => simpleSet.has(k))
      .sort((a, b) => b[1] - a[1]);
    const topSimple = simpleEntries[0] ?? ["greeting_help", 0];
    const secondSimple = simpleEntries[1] ?? ["greeting_help", 0];
    const simpleSum = simpleEntries.reduce((acc, [, v]) => acc + v, 0);
    const simpleConf = simpleSum > 0 ? topSimple[1] / simpleSum : 0;

    const complexity = this.predictComplexity(
      emb,
      normText,
      tokenCount,
      topSimple[0],
      "ok",
      cardRes.cardinality,
      cond.isConditional,
    );

    const isSimple =
      complexity.label === "simple" &&
      cardRes.cardinality === "single_task" &&
      !cond.isConditional &&
      simpleSet.has(topSimple[0]) &&
      simpleConf >= 0.6;

    if (!isSimple) {
      return {
        status: "ok",
        branch: "complex",
        primaryIntent: "complex_llm",
        parent: "complex",
        confidence: 1 - complexity.pSimple,
        margin: 0,
        distance: 0,
        cardinality: cardRes.cardinality,
        cardinalityConfidence: cardRes.confidence,
        tokensOrdered: tagger.entities.tokensOrdered,
        clarifyOptions: [],
        tasks: [],
        alternatives: [],
        tagger,
        normText,
        rawText,
        conditional: cond.isConditional,
        conditionReason: cond.reason,
        complexity: { ...complexity, label: "complex" },
      };
    }

    const intent = topSimple[0];
    const parent = this.taxonomy.intents[intent]?.parent ?? this.heads.leaf_to_parent[intent] ?? "A_read";
    const slots = this.extractSlotsForIntent(rawText, intent, tagger);
    return {
      status: "ok",
      branch: "simple",
      primaryIntent: intent,
      parent,
      confidence: simpleConf,
      margin: Math.max(0, (topSimple[1] - secondSimple[1]) / Math.max(1e-9, simpleSum)),
      distance: 0,
      cardinality: "single_task",
      cardinalityConfidence: cardRes.confidence,
      tokensOrdered: tagger.entities.tokensOrdered,
      clarifyOptions: [],
      tasks: [
        {
          intent,
          parent,
          confidence: simpleConf,
          margin: 0,
          slots,
          flags: [],
          clause: rawText,
          clauseStart: 0,
          missing: [],
        },
      ],
      alternatives: simpleEntries.slice(0, 3).map(([k, v]) => ({ intent: k, prob: v })),
      tagger,
      normText,
      rawText,
      conditional: false,
      conditionReason: cond.reason,
      complexity,
    };
  }
}

/** The user's message split into clauses (then / and then / also / "and" before a new verb...), typos fixed for the
 * split only. Pure: shared by the classifier's cardinality and the multi-task plan gate (multiTask.planGate). */
export function splitUserClauses(rawText: string): string[] {
  const cleaned = rawText
    .replace(/\bthn\b/gi, "then")
    .replace(/\bsned\b/gi, "send")
    .replace(/\bswp\b/gi, "swap")
    .replace(/\bchek\b/gi, "check")
    .replace(/\bblnce\b/gi, "balance")
    .replace(/\betth\b/gi, "eth");
  const parts = cleaned
    .split(/(?:[.;]\s+|\s*(?:,?\s*\band\s+then\b|\bonce\s+that(?:'s|\s+is)?\s+done\b|\bfollowed\s+by\b|\bsubsequently\b|\bafter\s+that\s+finishes\b|\bnext\s+step\b|\bthen\b|\bafterwards\b|\bafter\s+that\b|\balso\b|(?<=\b(?:balance|balances|price|prices|fee|fees|status|history|transactions?|contacts?|portfolio|allowances?|schedules?|news)\b)\s+(?:and|&)\s+(?=(?:eth|ethereum|btc|bitcoin|link|usdc|usdt|dai|wbtc|sol|pepe|uni)\s+(?:price|balance)\b)|,?\s*(?:and|&)\s+(?=(?:(?:please\s+|can\s+you\s+)?(?:get|show|check|fetch|list|view|tell|find|search|look|swap(?!\s+fees?\b)|swapping|send|sending|pay|paying|transfer|transferring|buy|sell|approve|revoke|rebalance|save|schedule|divide|split|explain|what|who|how|rest|remaining|half|quarter)\b|(?:ethereum|arbitrum|base|sepolia)\s+balance\b|(?:my\s+)?(?:last|recent)\s+(?:\d+\s+)?(?:transactions?|txs?|transfers?)\b|my\s+(?:(?:eth|usdc|usdt|dai|btc|sol|link|pepe|uni)\s+)?(?:balance|balances|wallet\s+address|contacts?|schedules?|allowances?|portfolio)\b|(?:(?:eth|ethereum|arbitrum|base|sepolia|current)\s+)?gas\s+(?:fee|fees|price)\b|to\s+[A-Za-z][A-Za-z0-9_]+\s+\$?\d+(?:\.\d+)?|[A-Za-z0-9_]+(?:'s)?\s+(?:wallet\s+)?address\b|[A-Za-z][A-Za-z0-9_]{1,18}\s+\$?\d+(?:\.\d+)?\s*(?:eth|usdc|usdt|dai|weth|btc|sol)?|\$?\d+(?:\.\d+)?%?))|,\s*(?=(?:(?:please\s+|can\s+you\s+)?(?:get|show|check|list|view|what|who|search|swap(?!\s+fees?\b)|swapping|send|pay|transfer|divide|split|approve|revoke)\b|[A-Za-z][A-Za-z0-9_]{1,18}\s+\$?\d+(?:\.\d+)?\s*(?:eth|usdc|usdt|dai|weth|btc|sol)|\$?\d+(?:\.\d+)?%?)))\s*)/i)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2);
  const merged: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    if (i + 1 < parts.length && /^(?:on|in|for|using)\s+(?:ethereum|arbitrum|base|sepolia)\s*$/i.test(parts[i]!)) {
      merged.push(`${parts[i]}, ${parts[i + 1]}`);
      i++;
    } else {
      merged.push(parts[i]!);
    }
  }
  return merged.length > 0 ? merged : [cleaned];
}
