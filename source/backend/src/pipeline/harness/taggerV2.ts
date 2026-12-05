// @pipeline intent
/**
 * Runtime for the token tagger v2 (LocalTaggerNet, models/tagger_v2.onnx + config/tagger_config_v2.json,
 * loaded through AssetSource): finds contacts, relations, pronouns, addresses, ENS names, amounts,
 * tokens and account references, with an intent guess. Tokenization, FNV-1a hashing (UTF-8 bytes via
 * TextEncoder, so it runs in the web worker) and the 28 contextual features mirror the training script.
 */
import * as ort from "onnxruntime-web";
import type { AssetSource } from "../intent/assets";
import { TOKENS } from "../../swap/aggregator";
import { isLinkTicker } from "./linkWord";

export interface TaggerConfig {
  version: string;
  nb: number;
  g: number;
  nf: number;
  max_len: number;
  tags: string[];
  intents: string[];
  known_tokens: string[];
  known_chains: string[];
  pronouns_person: string[];
  pronouns_thing: string[];
  relatives: string[];
  word_numbers?: string[];
  non_entity_words: string[];
  malicious_cues: string[];
  automation_cues: string[];
  contact_cues: string[];
}

export interface TaggedToken {
  text: string;
  start: number;
  end: number;
  tag: string;
  confidence: number;
}

export interface TaggerResult {
  tokens: TaggedToken[];
  intent: string;
  intentConfidence: number;
  urlSpans?: Array<{ text: string; start: number; end: number }>;
  piiSpans?: Array<{ text: string; start: number; end: number }>;
  entities: {
    addresses: string[];
    ensNames: string[];
    txHashes: string[];
    amounts: string[];
    ignoredAmounts: string[];
    tokensOrdered: string[];
    tokensSrc: string[];
    tokensDst: string[];
    contacts: string[];
    mentions: string[];
    relations: string[];
    pronouns: string[];
    chainsSrc: string[];
    chainsDst: string[];
    accountRefs: string[];
    urls?: string[];
    pii?: string[];
  };
}

export const WORD_NUMBER_MAP: Readonly<Record<string, string>> = {
  zero: "0",
  one: "1",
  two: "2",
  three: "3",
  four: "4",
  five: "5",
  six: "6",
  seven: "7",
  eight: "8",
  nine: "9",
  ten: "10",
  eleven: "11",
  twelve: "12",
  thirteen: "13",
  fourteen: "14",
  fifteen: "15",
  sixteen: "16",
  seventeen: "17",
  eighteen: "18",
  nineteen: "19",
  twenty: "20",
  thirty: "30",
  forty: "40",
  fifty: "50",
  sixty: "60",
  seventy: "70",
  eighty: "80",
  ninety: "90",
  hundred: "100",
  thousand: "1000",
};

export const RELATIVE_AMOUNT_WORDS = new Set(["half", "quarter", "third", "all", "everything", "rest", "remaining", "remainder", "max"]);

const ALL_AMT_WORDS = new Set([...Object.keys(WORD_NUMBER_MAP), ...RELATIVE_AMOUNT_WORDS]);

/** Converts written compound number phrases like "zero point five" -> "0.5", "twenty five" -> "25", "2o" -> "20". */
export function parseWordNumberPhrase(phrase: string): string | null {
  const low = phrase.trim().toLowerCase();
  if (/^\d+(?:\.\d+)?$/.test(low)) return low;
  if (/^2o$/i.test(low)) return "20";
  if (WORD_NUMBER_MAP[low]) return WORD_NUMBER_MAP[low]!;
  const pointM = low.match(/^(zero|one|two|three|four|five|six|seven|eight|nine|ten)?\s*point\s+([a-z\s]+)$/);
  if (pointM) {
    const whole = pointM[1] ? WORD_NUMBER_MAP[pointM[1]] ?? "0" : "0";
    const fracDigits = pointM[2]!
      .trim()
      .split(/\s+/)
      .map((w) => WORD_NUMBER_MAP[w] ?? "")
      .join("");
    if (fracDigits && /^\d+$/.test(fracDigits)) return `${whole}.${fracDigits}`;
  }
  const parts = low.split(/[\s-]+/).filter(Boolean);
  if (parts.length === 2 && WORD_NUMBER_MAP[parts[0]!] && WORD_NUMBER_MAP[parts[1]!]) {
    const a = Number(WORD_NUMBER_MAP[parts[0]!]);
    const b = Number(WORD_NUMBER_MAP[parts[1]!]);
    if (b === 100 || b === 1000) return String(a * b);
    if (a >= 20 && b < 10) return String(a + b);
  }
  return null;
}

const UTF8 = new TextEncoder();

function fnv1a32(text: string): number {
  // TextEncoder, not Buffer: the same UTF-8 bytes, and it exists in the app's web worker too.
  const bytes = UTF8.encode(text);
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i]!;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

/**
 * An address, `0x` / `0X` + exactly 40 hex, claimed before anything else even when glued on either side
 * ("send 0.00100x…41C5" → "0.0010" and the address; masking-fix rule: structured values first).
 */
export const GLUED_ADDRESS_RE = /0[xX][0-9a-fA-F]{40}(?![0-9a-fA-F])/g;

// Keep URLs/links, IPv6, hyphenated codes, password tokens, +phones, and Unicode words intact while preserving 0x hex, @mentions, and 0.01eth splits.
const TOKEN_RE =
  /(?:https?|hxxps?|ftp|wss?|ws|ipfs|walletapp):(?:\\?\/){2}(?:(?:\([^)\s]*\))|(?!\.\.)[^\s<>"',;)\]}])+|(?:ethereum|mailto|tel):(?:(?:\([^)\s]*\))|(?!\.\.)[^\s<>"',;)\]}])+|\/\/[A-Za-z0-9_.-]+\.[A-Za-z]{2,}(?:(?:\([^)\s]*\))|(?!\.\.)[^\s<>"',;)\]}])*|(?:&#\d+;){4,}[^\s<>"',;)\]}]+|https?(?:%3A|%253A)(?:%2F|%252F){2}[^\s<>"',;)\]}]+|aHR0c[A-Za-z0-9+/=]{8,}|0[xX][a-fA-F0-9]+|@[A-Za-z0-9_.-]+|[A-Za-z0-9_.-]+@[A-Za-z0-9_.-]+|\d+\.\d+(?!\.[A-Za-z0-9_-])|(?:^|(?<=[\s(,]))\.\d+|localhost:\d+(?:\/(?:(?:\([^)\s]*\))|(?!\.\.)[^\s<>"',;)\]}])*)?|[A-Za-z0-9_-]+(?:(?:\[\.\]|\(\.\)|\{dot\}|\(dot\)|\{slash\}|\*)[A-Za-z0-9_-]+)+(?::\d+)?(?:\/[^\s<>"',;)\]}]+)?|[A-Za-z0-9_-]+,[A-Za-z]{2,}\/[^\s<>"',;)\]}]+|[A-Za-z0-9_\u0400-\u04FF-]+(?:[.\u3002][A-Za-z0-9_\u0400-\u04FF-]+)+(?:@[A-Za-z0-9_.-]+)?(?::\d+)?(?:\/(?:(?:\([^)\s]*\))|(?!\.\.)(?!\.[A-Z][a-z])[^\s<>"',;)\]}])*|[?#][^\s<>"',;)\]}]+)?|[A-Za-z0-9_]*[!@#$%^&*][A-Za-z0-9_!@#$%^&*-]+|[A-Za-z]+\d+[!@#$%^&*]+|[0-9a-fA-F]{1,4}(?::[0-9a-fA-F]{0,4}){2,7}|[A-Z0-9]{3,5}(?:-[A-Z0-9]{3,5}){2,3}|\+\d+|\d+|[A-Za-z][A-Za-z0-9_]*(?:'[A-Za-z]+)?|[\p{L}\p{M}]+|%/giu;

const URL_TRAIL_RE = /[.!?]+$/;
const URL_SYNTAX_RE = /(?:\/\/|\\?\/|mailto:|ethereum:|\[\.\]|\(\.\)|\{dot\}|\(dot\)|\{slash\}|\*|%2f|%3a|&#\d+;|^aHR0c|^localhost:\d+|\/|(?<![\d.])\.[A-Za-z\u0400-\u04FF]{2,}|\u3002|[A-Za-z],[A-Za-z])/i;
const SPOKEN_URL_JOINERS = new Set(["dot", "slash", "hyphen", "c0m"]);

/** The tag a token's shape alone decides: structured values are never left to the model's guess. */
function shapeTag(text: string): "txhash" | "addr" | "ens" | null {
  if (/^0x[0-9a-fA-F]{64}$/.test(text)) return "txhash";
  if (/^0x[0-9a-fA-F]{40}$/.test(text)) return "addr";
  if (/^[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*\.(?:eth|bnb|sol|arb|base)$/.test(text)) return "ens";
  return null;
}

/** Full-width ASCII ("０.１", "ＥＴＨ") as plain ASCII, one character for one, so offsets into the raw text hold. */
export const foldWidth = (s: string): string => s.replace(/[\uFF01-\uFF5E]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));

/** Tokens of `raw` with offsets into `raw`; their text is width-folded ("０.１" is the token "0.1"). */
export function tokenizeWithSpans(raw: string): Array<{ text: string; start: number; end: number }> {
  const text = foldWidth(raw);
  const out: Array<{ text: string; start: number; end: number }> = [];
  const pushTok = (tok: string, start: number, end: number) => {
    if ((tok.includes(".") || tok.includes("://") || tok.includes("/") || tok.includes("\u3002")) && !tok.endsWith(")")) {
      const trimmed = tok.replace(URL_TRAIL_RE, "");
      if (trimmed && trimmed.length < tok.length) {
        out.push({ text: trimmed, start, end: start + trimmed.length });
        return;
      }
    }
    out.push({ text: tok, start, end });
  };
  const between = (from: number, to: number) => {
    for (const m of text.slice(from, to).matchAll(TOKEN_RE)) pushTok(m[0], from + m.index, from + m.index + m[0].length);
  };
  let from = 0;
  for (const a of text.matchAll(GLUED_ADDRESS_RE)) {
    if (a.index >= 9 && text.slice(a.index - 9, a.index).toLowerCase() === "ethereum:") continue;
    between(from, a.index);
    out.push({ text: `0x${a[0].slice(2)}`, start: a.index, end: a.index + a[0].length }); // "0X…" read as "0x…"; the span stays raw
    from = a.index + a[0].length;
  }
  between(from, text.length);
  return out;
}

/**
 * Full token names the tagger model wasn't trained on, with their symbols: always a token, never a person or PII
 * ("swap eth for tether" read "tether" as a contact). Not added to `known_tokens`, which is also a model input.
 * Short names that can be people (link, sol, uni, op) are left to the model. Retrain: row `tagger-names`.
 */
const TOKEN_NAMES: Readonly<Record<string, string>> = {
  tether: "USDT", ether: "ETH", bitcoin: "BTC", chainlink: "LINK", uniswap: "UNI", solana: "SOL",
};

/**
 * Every approved token's symbol (swap/sepolia.json), read as a token after the model runs. The model's own
 * `known_tokens` (an input feature, left as trained) lacks EURC, PYUSD, GHO and USDe. Retrain: row `tagger-names`.
 */
const APPROVED_TOKENS: ReadonlySet<string> = new Set(TOKENS.map((t) => t.symbol.toLowerCase()));

const COMMON_NON_PERSON_WORDS = new Set([
  "another", "other", "others", "interact", "connect", "transact", "do", "does",
  "did", "done", "told", "said", "say", "tell", "make", "made", "take", "vanish",
  "whitelisted", "trusted", "known", "unknown", "external", "internal", "some",
  "any", "every", "each", "someone", "anyone", "everyone", "nobody", "something",
  "bitcoin", "btc", "solana", "solona", "ethereum", "eth", "polygon", "arbitrum",
  "optimism", "base", "avalanche", "usdc", "usdt", "dai", "weth", "wbtc", "pepe",
  "link", "uni", "it", "this", "that", "these", "those", "here", "there", "me",
  "you", "your", "yours", "him", "her", "them", "they", "their", "save", "book",
  "wallet", "wallets", "account", "accounts", "address", "addresses", "contract",
  "contracts", "token", "tokens", "network", "networks", "chain", "chains",
  "onlt", "only", "please", "pls", "now", "today", "later", "earlier", "before",
  "after", "yesterday", "tomorrow", "transaction", "transactions", "transfer",
  "swap", "balance", "history", "gas", "fee", "fees", "slippage", "price",
  "phish", "scam", "defi", "nft", "nfts", "layer", "layers", "stake", "staking",
  "yield", "mining", "mine", "buy", "sell", "hold", "hodl", "hide", "recover",
  "reset", "claim", "verify", "check", "stay", "run", "set", "get", "access",
  "moonbirds", "metamask", "uniswap", "opensea", "gpay", "paypal", "chips",
  "friends", "friend", "colleagues", "colleague", "mates", "mate", "buddies", "buddy", "team", "people", "contacts",
  "divide", "split", "among", "between", "equally", "equal", "ratio", "percent",
  "modify", "change", "edit", "adjust", "revise", "confirm", "cancel", "abort",
  "protected", "protect", "protection", "unprotected", "private", "public", "safe", "secure", "gift", "gifts",
  "script", "alert", "iframe", "svg", "img", "html", "body",
  ...Object.keys(WORD_NUMBER_MAP),
  ...RELATIVE_AMOUNT_WORDS,
]);

function stripPossessive(low: string): string {
  return low.endsWith("'s") && low.length > 2 ? low.slice(0, -2) : low;
}

function ngramsForToken(tok: string, maxG: number): string[] {
  let low = tok.toLowerCase();
  if (low.endsWith("'s")) low = low.slice(0, -2);
  const grams = [`w=${low}`];
  const padded = `<${low}>`;
  for (const n of [3, 4, 5]) {
    if (padded.length >= n) {
      for (let i = 0; i <= padded.length - n; i++) {
        grams.push(`c${n}=${padded.slice(i, i + n)}`);
        if (grams.length >= maxG) return grams.slice(0, maxG);
      }
    }
  }
  return grams.slice(0, maxG);
}

function softmax(arr: Float32Array | number[]): number[] {
  let max = -Infinity;
  for (let i = 0; i < arr.length; i++) if (arr[i]! > max) max = arr[i]!;
  const exps = new Array<number>(arr.length);
  let sum = 0;
  for (let i = 0; i < arr.length; i++) {
    const v = Math.exp(arr[i]! - max);
    exps[i] = v;
    sum += v;
  }
  for (let i = 0; i < arr.length; i++) exps[i]! /= sum || 1;
  return exps;
}

export class TaggerV2 {
  private sess: ort.InferenceSession;
  public readonly cfg: TaggerConfig;
  private readonly knownTokens: Set<string>;
  private readonly knownChains: Set<string>;
  private readonly pronounsPerson: Set<string>;
  private readonly pronounsThing: Set<string>;
  private readonly relatives: Set<string>;
  private readonly nonEntityWords: Set<string>;
  private readonly maliciousCues: Set<string>;
  private readonly automationCues: Set<string>;
  private readonly contactCues: Set<string>;

  private constructor(sess: ort.InferenceSession, cfg: TaggerConfig) {
    this.sess = sess;
    this.cfg = cfg;
    this.knownTokens = new Set(cfg.known_tokens);
    this.knownChains = new Set(cfg.known_chains);
    this.pronounsPerson = new Set(cfg.pronouns_person);
    this.pronounsThing = new Set(cfg.pronouns_thing);
    this.relatives = new Set(cfg.relatives);
    this.nonEntityWords = new Set(cfg.non_entity_words);
    this.maliciousCues = new Set(cfg.malicious_cues);
    this.automationCues = new Set(cfg.automation_cues);
    this.contactCues = new Set(cfg.contact_cues);
  }

  /** Loads tagger_v2 from the app's assets. */
  static async load(assets: AssetSource): Promise<TaggerV2> {
    const cfg = (await assets.json("config/tagger_config_v2.json")) as TaggerConfig;
    const sess = await ort.InferenceSession.create(await assets.bytes("models/tagger_v2.onnx"));
    return new TaggerV2(sess, cfg);
  }

  async predict(text: string): Promise<TaggerResult> {
    const spans = tokenizeWithSpans(text).slice(0, this.cfg.max_len);
    const T = spans.length;
    if (T === 0) {
      return {
        tokens: [],
        intent: "other",
        intentConfidence: 0,
        entities: {
          addresses: [], ensNames: [], txHashes: [], amounts: [], ignoredAmounts: [],
          tokensOrdered: [], tokensSrc: [], tokensDst: [], contacts: [], mentions: [],
          relations: [], pronouns: [], chainsSrc: [], chainsDst: [], accountRefs: [],
        },
      };
    }

    const { nb, g, nf } = this.cfg;
    const wData = new BigInt64Array(T * g);
    const fData = new Float32Array(T * nf);
    const mData = new Float32Array(T);
    const lows = spans.map((s) => stripPossessive(s.text.toLowerCase()));

    const isNumOrWord = (s: string) => /^\d+(?:\.\d+)?$|^\.\d+$|^2o$/i.test(s) || ALL_AMT_WORDS.has(s);
    const isAddr = (s: string) => /^0x[a-fA-F0-9]{40}$/.test(s);
    const isTxHash = (s: string) => /^0x[a-fA-F0-9]{64}$/.test(s);
    const isEns = (s: string) => /^[a-z0-9_-]{2,}\.(?:eth|bnb|sol|arb|base)$/.test(s);
    const isMention = (s: string) => /^@[A-Za-z0-9_.-]{2,}$/.test(s);

    for (let i = 0; i < T; i++) {
      const raw = spans[i]!.text;
      const low = lows[i]!;
      const prev = i > 0 ? lows[i - 1]! : "";
      const nxt = i + 1 < T ? lows[i + 1]! : "";

      mData[i] = 1.0;
      const grams = ngramsForToken(raw, g);
      for (let gi = 0; gi < grams.length && gi < g; gi++) {
        wData[i * g + gi] = BigInt(1 + (fnv1a32(grams[gi]!) % (nb - 1)));
      }

      const o = i * nf;
      fData[o + 0] = isAddr(raw) ? 1 : 0;
      fData[o + 1] = isEns(low) ? 1 : 0;
      fData[o + 2] = isTxHash(raw) ? 1 : 0;
      fData[o + 3] = isNumOrWord(low) ? 1 : 0;
      fData[o + 4] = this.knownTokens.has(low) ? 1 : 0;
      fData[o + 5] = this.knownChains.has(low) ? 1 : 0;
      fData[o + 6] = this.pronounsPerson.has(low) ? 1 : 0;
      fData[o + 7] = this.pronounsThing.has(low) ? 1 : 0;
      fData[o + 8] = this.relatives.has(low) ? 1 : 0;
      fData[o + 9] = low === "my" || low === "mera" || low === "meri" || low === "mere" ? 1 : 0;
      fData[o + 10] = isMention(raw) || (i > 0 && /^[A-Z][a-z]+$/.test(raw)) ? 1 : 0;
      fData[o + 11] = isMention(raw) || /^[A-Z][a-z]+$/.test(raw) ? 1 : 0;
      fData[o + 12] = /^[A-Z]{2,10}$/.test(raw) ? 1 : 0;
      fData[o + 13] = /^(?:account|acct|wallet|vault|address|addr)$/.test(low) ? 1 : 0;
      fData[o + 14] = /^(?:to|for|called|named|from|of|ko|among)$/.test(prev) ? 1 : 0;
      fData[o + 15] = /^(?:my|mera|meri|mere)$/.test(prev) ? 1 : 0;
      fData[o + 16] = /^(?:to|better|instead|make|actually|wait|no|is|than)$/.test(prev) ? 1 : 0;
      fData[o + 17] = /^(?:is|address|wallet|has|was|ko)$/.test(nxt) ? 1 : 0;
      fData[o + 18] = nxt !== "" && isNumOrWord(nxt) ? 1 : 0;
      fData[o + 19] = prev !== "" && isNumOrWord(prev) ? 1 : 0;
      fData[o + 20] = this.knownTokens.has(nxt) ? 1 : 0;
      fData[o + 21] = this.pronounsPerson.has(nxt) || this.relatives.has(nxt) ? 1 : 0;
      fData[o + 22] = this.nonEntityWords.has(low) ? 1 : 0;
      fData[o + 23] = this.maliciousCues.has(low) ? 1 : 0;
      fData[o + 24] = this.automationCues.has(low) ? 1 : 0;
      fData[o + 25] = this.contactCues.has(low) ? 1 : 0;
      fData[o + 26] = Math.min(raw.length, 20) / 20.0;
      fData[o + 27] = i / Math.max(T - 1, 1);
    }

    const res = await this.sess.run({
      w: new ort.Tensor("int64", wData, [1, T, g]),
      f: new ort.Tensor("float32", fData, [1, T, nf]),
      m: new ort.Tensor("float32", mData, [1, T]),
    });

    const lt = res.logits_tag!.data as Float32Array;
    const li = res.logits_intent!.data as Float32Array;
    const nTags = this.cfg.tags.length;

    const tokens: TaggedToken[] = [];
    const entities: TaggerResult["entities"] = {
      addresses: [], ensNames: [], txHashes: [], amounts: [], ignoredAmounts: [],
      tokensOrdered: [], tokensSrc: [], tokensDst: [], contacts: [], mentions: [],
      relations: [], pronouns: [], chainsSrc: [], chainsDst: [], accountRefs: [],
      urls: [], pii: [],
    };
    const urlSpans: Array<{ text: string; start: number; end: number }> = [];
    const piiSpans: Array<{ text: string; start: number; end: number }> = [];
    const seenTokens = new Set<string>();

    for (let i = 0; i < T; i++) {
      const slice = lt.subarray(i * nTags, (i + 1) * nTags);
      const probs = softmax(slice);
      let bestIdx = 0;
      for (let j = 1; j < probs.length; j++) if (probs[j]! > probs[bestIdx]!) bestIdx = j;
      const tokText = spans[i]!.text;
      const low = lows[i]!;
      const prev = i > 0 ? lows[i - 1]! : "";
      const nxt = i + 1 < T ? lows[i + 1]! : "";

      // A hash, address, or ENS name is always shape-decided first; then @mentions and known tokens/chains
      const shaped = shapeTag(tokText);
      let tag = shaped ?? this.cfg.tags[bestIdx]!;
      if (!shaped) {
        if (isMention(tokText)) tag = "contact";
        else if (/^\d{1,2}:\d{2}$/.test(low) || /^\d{1,2}(?:am|pm)$/i.test(low) || ((/^\d+(?:\.\d+)?$/.test(low) || WORD_NUMBER_MAP[low] || /^2o$/i.test(low)) && (nxt === "am" || nxt === "pm" || nxt === "hr" || nxt === "hrs" || nxt === "hour" || nxt === "hours" || nxt === "min" || nxt === "mins" || nxt === "minute" || nxt === "minutes" || nxt === "sec" || nxt === "secs" || nxt === "second" || nxt === "seconds" || nxt === "day" || nxt === "days" || nxt === "week" || nxt === "weeks" || nxt === "month" || nxt === "months" || nxt === "year" || nxt === "years"))) {
          tag = "amt_ignore";
        } else if (WORD_NUMBER_MAP[low] || /^2o$/i.test(low)) {
          if (prev === "account" || prev === "acct" || prev === "acc" || prev === "step" || prev === "part") {
            tag = "account_ref";
          } else if (prev === "slippage") {
            tag = "amt_ignore";
          }
          // Otherwise keep the neural tagger's amt vs amt_ignore vs none prediction
        } else if (TOKEN_NAMES[low]) {
          if (tag !== "tok_dst") tag = "tok_src";
        } else if (low === "link" && !isLinkTicker(tokText, lows.slice(Math.max(0, i - 2), i).join(" "))) {
          // "a payment link", "the link": the word, not Chainlink's ticker (linkWord.ts)
          if (tag === "tok_src" || tag === "tok_dst") tag = "none";
        } else if ((this.knownTokens.has(low) || APPROVED_TOKENS.has(low)) && !this.knownChains.has(low) && tag !== "contact") {
          if (tag !== "tok_dst") tag = "tok_src";
        } else if (low === "base" && (prev === "on" || prev === "to" || prev === "from" || prev === "about")) {
          tag = "chain_src";
        } else if (tag === "contact" && COMMON_NON_PERSON_WORDS.has(low)) {
          tag = "none";
        } else if (tag === "url") {
          const hasSyntax = URL_SYNTAX_RE.test(tokText) && !/^\d+(?:\.\d+)?$/.test(tokText) && !tokText.startsWith("@") && !/^tel:/i.test(tokText);
          if (!hasSyntax && !/^\d{9,10}$/.test(tokText)) {
            let inSpokenChain = false;
            let singleCharCount = 0;
            for (let j = Math.max(0, i - 4); j < Math.min(T, i + 5); j++) {
              if (SPOKEN_URL_JOINERS.has(lows[j]!)) inSpokenChain = true;
              if (spans[j]!.text.length === 1) singleCharCount++;
            }
            if (!inSpokenChain && !(singleCharCount >= 4 && (lows.slice(Math.max(0, i - 4), Math.min(T, i + 5)).includes("h") || lows.slice(Math.max(0, i - 4), Math.min(T, i + 5)).includes("w")))) {
              tag = "none";
            }
          }
        }
      }
      tokens.push({
        text: tokText,
        start: spans[i]!.start,
        end: spans[i]!.end,
        tag,
        confidence: probs[bestIdx]!,
      });

      switch (tag) {
        case "addr": entities.addresses.push(tokText); break;
        case "ens": entities.ensNames.push(tokText); break;
        case "txhash": entities.txHashes.push(tokText); break;
        case "amt": {
          // Keep raw numeric token if numeric; keep word token normalized in amounts for intent extraction
          const normAmt = WORD_NUMBER_MAP[low] ?? (/^2o$/i.test(low) ? "20" : tokText);
          entities.amounts.push(normAmt);
          break;
        }
        case "amt_ignore": entities.ignoredAmounts.push(tokText); break;
        case "tok_src":
        case "tok_dst": {
          const sym = TOKEN_NAMES[low] ?? tokText.toUpperCase();
          if (!seenTokens.has(sym)) {
            seenTokens.add(sym);
            entities.tokensOrdered.push(sym);
          }
          if (tag === "tok_src") entities.tokensSrc.push(sym);
          else entities.tokensDst.push(sym);
          break;
        }
        case "contact": {
          const cleanName = tokText.replace(/^@/, "").replace(/'s$/i, "");
          if (isMention(tokText)) entities.mentions.push(cleanName);
          if (cleanName.length >= 2 && !COMMON_NON_PERSON_WORDS.has(cleanName.toLowerCase())) {
            entities.contacts.push(cleanName);
          }
          break;
        }
        case "rel": entities.relations.push(stripPossessive(tokText.toLowerCase())); break;
        case "pronoun": entities.pronouns.push(tokText.toLowerCase()); break;
        case "chain_src": entities.chainsSrc.push(tokText.toLowerCase()); break;
        case "chain_dst": entities.chainsDst.push(tokText.toLowerCase()); break;
        case "account_ref": entities.accountRefs.push(tokText); break;
        case "url": {
          const sp = spans[i]!;
          const last = urlSpans[urlSpans.length - 1];
          if (last && /^[\s./:[\](){}-]*$/.test(text.slice(last.end, sp.start))) {
            last.end = sp.end;
            last.text = text.slice(last.start, last.end);
            entities.urls![entities.urls!.length - 1] = last.text;
          } else {
            entities.urls!.push(tokText);
            urlSpans.push({ text: tokText, start: sp.start, end: sp.end });
          }
          break;
        }
        case "pii": {
          const sp = spans[i]!;
          const last = piiSpans[piiSpans.length - 1];
          if (last && /^[\s.,/:-]*$/.test(text.slice(last.end, sp.start))) {
            last.end = sp.end;
            last.text = text.slice(last.start, last.end);
            entities.pii![entities.pii!.length - 1] = last.text;
          } else {
            entities.pii!.push(tokText);
            piiSpans.push({ text: tokText, start: sp.start, end: sp.end });
          }
          break;
        }
      }
    }

    const intProbs = softmax(li);
    let bestIntIdx = 0;
    for (let j = 1; j < intProbs.length; j++) if (intProbs[j]! > intProbs[bestIntIdx]!) bestIntIdx = j;

    return {
      tokens,
      intent: this.cfg.intents[bestIntIdx]!,
      intentConfidence: intProbs[bestIntIdx]!,
      urlSpans,
      piiSpans,
      entities,
    };
  }
}
