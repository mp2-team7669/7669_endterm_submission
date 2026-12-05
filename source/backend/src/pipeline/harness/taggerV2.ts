// @pipeline intent
/**
 * Runtime for the token tagger v2 (LocalTaggerNet, models/tagger_v2.onnx + config/tagger_config_v2.json,
 * loaded through AssetSource): finds contacts, relations, pronouns, addresses, ENS names, amounts,
 * tokens and account references, with an intent guess. Tokenization, FNV-1a hashing (UTF-8 bytes via
 * TextEncoder, so it runs in the web worker) and the 28 contextual features mirror the training script.
 */
import * as ort from "onnxruntime-web";
import type { AssetSource } from "../intent/assets";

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
  entities: {
    addresses: string[];
    ensNames: string[];
    txHashes: string[];
    amounts: string[];
    ignoredAmounts: string[];
    tokensSrc: string[];
    tokensDst: string[];
    contacts: string[];
    relations: string[];
    pronouns: string[];
    chainsSrc: string[];
    chainsDst: string[];
    accountRefs: string[];
  };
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

// Split decimal/integer amounts before glued tickers (e.g. "0.01eth", "100usdc") while preserving dotted domains ("alice.eth", "0.01.eth").
const TOKEN_RE =
  /0[xX][a-fA-F0-9]+|\d+\.\d+(?!\.[A-Za-z0-9_-])|(?:^|(?<=[\s(,]))\.\d+|[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+|\d+|[A-Za-z][A-Za-z0-9_]*(?:'[A-Za-z]+)?/g;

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
  const between = (from: number, to: number) => {
    for (const m of text.slice(from, to).matchAll(TOKEN_RE)) out.push({ text: m[0], start: from + m.index, end: from + m.index + m[0].length });
  };
  let from = 0;
  for (const a of text.matchAll(GLUED_ADDRESS_RE)) {
    between(from, a.index);
    out.push({ text: `0x${a[0].slice(2)}`, start: a.index, end: a.index + a[0].length }); // "0X…" read as "0x…"; the span stays raw
    from = a.index + a[0].length;
  }
  between(from, text.length);
  return out;
}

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
          tokensSrc: [], tokensDst: [], contacts: [], relations: [], pronouns: [],
          chainsSrc: [], chainsDst: [], accountRefs: [],
        },
      };
    }

    const { nb, g, nf } = this.cfg;
    const wData = new BigInt64Array(T * g);
    const fData = new Float32Array(T * nf);
    const mData = new Float32Array(T);
    const lows = spans.map((s) => stripPossessive(s.text.toLowerCase()));

    const isNum = (s: string) => /^\d+(?:\.\d+)?$/.test(s);
    const isAddr = (s: string) => /^0x[a-fA-F0-9]{40}$/.test(s);
    const isTxHash = (s: string) => /^0x[a-fA-F0-9]{64}$/.test(s);
    const isEns = (s: string) => /^[a-z0-9-]{2,}\.(?:eth|bnb|sol|arb|base)$/.test(s);

    for (let i = 0; i < T; i++) {
      const raw = spans[i]!.text;
      const low = lows[i];
      const prev = i > 0 ? lows[i - 1] : "";
      const nxt = i + 1 < T ? lows[i + 1] : "";

      mData[i] = 1.0;
      const grams = ngramsForToken(raw, g);
      for (let gi = 0; gi < grams.length && gi < g; gi++) {
        wData[i * g + gi] = BigInt(1 + (fnv1a32(grams[gi]!) % (nb - 1)));
      }

      const o = i * nf;
      fData[o + 0] = isAddr(raw) ? 1 : 0;
      fData[o + 1] = isEns(low!) ? 1 : 0;
      fData[o + 2] = isTxHash(raw) ? 1 : 0;
      fData[o + 3] = isNum(low!) ? 1 : 0;
      fData[o + 4] = this.knownTokens.has(low!) ? 1 : 0;
      fData[o + 5] = this.knownChains.has(low!) ? 1 : 0;
      fData[o + 6] = this.pronounsPerson.has(low!) ? 1 : 0;
      fData[o + 7] = this.pronounsThing.has(low!) ? 1 : 0;
      fData[o + 8] = this.relatives.has(low!) ? 1 : 0;
      fData[o + 9] = low === "my" || low === "mera" || low === "meri" || low === "mere" ? 1 : 0;
      fData[o + 10] = i > 0 && /^[A-Z][a-z]+$/.test(raw) ? 1 : 0;
      fData[o + 11] = /^[A-Z][a-z]+$/.test(raw) ? 1 : 0;
      fData[o + 12] = /^[A-Z]{2,10}$/.test(raw) ? 1 : 0;
      fData[o + 13] = /^(?:account|acct|wallet|vault|address|addr)$/.test(low!) ? 1 : 0;
      fData[o + 14] = /^(?:to|for|called|named|from|of|ko)$/.test(prev!) ? 1 : 0;
      fData[o + 15] = /^(?:my|mera|meri|mere)$/.test(prev!) ? 1 : 0;
      fData[o + 16] = /^(?:to|better|instead|make|actually|wait|no|is|than)$/.test(prev!) ? 1 : 0;
      fData[o + 17] = /^(?:is|address|wallet|has|was|ko)$/.test(nxt!) ? 1 : 0;
      fData[o + 18] = nxt !== "" && isNum(nxt!) ? 1 : 0;
      fData[o + 19] = prev !== "" && isNum(prev!) ? 1 : 0;
      fData[o + 20] = this.knownTokens.has(nxt!) ? 1 : 0;
      fData[o + 21] = this.pronounsPerson.has(nxt!) || this.relatives.has(nxt!) ? 1 : 0;
      fData[o + 22] = this.nonEntityWords.has(low!) ? 1 : 0;
      fData[o + 23] = this.maliciousCues.has(low!) ? 1 : 0;
      fData[o + 24] = this.automationCues.has(low!) ? 1 : 0;
      fData[o + 25] = this.contactCues.has(low!) ? 1 : 0;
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
      tokensSrc: [], tokensDst: [], contacts: [], relations: [], pronouns: [],
      chainsSrc: [], chainsDst: [], accountRefs: [],
    };

    for (let i = 0; i < T; i++) {
      const slice = lt.subarray(i * nTags, (i + 1) * nTags);
      const probs = softmax(slice);
      let bestIdx = 0;
      for (let j = 1; j < probs.length; j++) if (probs[j]! > probs[bestIdx]!) bestIdx = j;
      const tokText = spans[i]!.text;
      // a hash, an address or an ENS name is known by its shape, whatever the model guessed ("0.1bob.eth": bob.eth)
      const tag = shapeTag(tokText) ?? this.cfg.tags[bestIdx]!;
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
        case "amt": entities.amounts.push(tokText); break;
        case "amt_ignore": entities.ignoredAmounts.push(tokText); break;
        case "tok_src": entities.tokensSrc.push(tokText.toUpperCase()); break;
        case "tok_dst": entities.tokensDst.push(tokText.toUpperCase()); break;
        case "contact": {
          const cleanName = tokText.replace(/'s$/i, "");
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
      }
    }

    const intProbs = softmax(li);
    let bestIntIdx = 0;
    for (let j = 1; j < intProbs.length; j++) if (intProbs[j]! > intProbs[bestIntIdx]!) bestIntIdx = j;

    return {
      tokens,
      intent: this.cfg.intents[bestIntIdx]!,
      intentConfidence: intProbs[bestIntIdx]!,
      entities,
    };
  }
}
