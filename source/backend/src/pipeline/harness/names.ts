// @pipeline masking
/**
 * Where the personal names are in the user's own text (docs/tasks/masking-fix.md §3), as spans of
 * that text. mask.ts hides each one as <PERSON_n> (or the slot ref); nothing here rewrites text.
 *
 *   1. names the app knows (address book, session memory): whole word, any case. Always masked,
 *      even when the name is a relation word ("Mom") or a public figure ("Vitalik").
 *   2. the tagger's `contact` tokens (adjacent ones joined: "Priyanka Sharma").
 *   3. position rules, the backstop for what the tagger missed: "my name is X", "i am X", "X ko",
 *      "pay / tell / ask / to / for X", "my friend X", "X's", and a transfer's recipient in any case
 *      ("send meera 0.001 eth", "send 5 eth to meera", "meera ko 5 eth bhejo").
 *
 * Never a name (unless the app knows it as one): verified tokens, networks, app and brand names,
 * Mittens / Paws, relation words, stop words, and DECISION(public-figures).
 */
import { escapeRegex } from "../intent/normalise/pyre";
import { VERIFIED_TOKENS } from "./mask"; // used inside functions only, so the import cycle is safe

export type Span = readonly [number, number];

/** DECISION(public-figures): public crypto figures stay visible so "what does Vitalik think" keeps its meaning. */
const PUBLIC_FIGURES: ReadonlySet<string> = new Set([
  "vitalik", "buterin", "satoshi", "nakamoto", "cz", "changpeng", "zhao", "gavin", "wood", "hayden", "adams",
  "sbf", "bankman-fried", "saylor", "musk", "elon",
]);

/** Relation words stay visible: they identify no one and the model needs them ("my son"). */
const RELATION_WORDS: ReadonlySet<string> = new Set([
  "friend", "friends", "buddy", "pal", "mate", "daughter", "son", "wife", "husband", "girlfriend", "gf",
  "boyfriend", "bf", "mom", "mum", "mother", "dad", "father", "brother", "bro", "sister", "sis", "cousin",
  "nephew", "niece", "uncle", "aunt", "colleague", "roommate", "partner", "landlord", "boss", "dost", "bhai",
  "behen", "beti", "beta", "papa", "mummy", "didi", "bhaiya", "chacha", "mama",
]);

const BRANDS = [
  "ethereum", "ether", "bitcoin", "solana", "polygon", "arbitrum", "optimism", "base", "avalanche", "sepolia",
  "mainnet", "testnet", "holesky", "goerli", "metamask", "uniswap", "sushiswap", "coinbase", "binance", "opensea",
  "etherscan", "infura", "alchemy", "chainlink", "aave", "compound", "curve", "lido", "ledger", "trezor", "rabby",
  "phantom", "gpay", "paypal", "upi", "venmo", "paytm", "phonepe", "google", "apple", "twitter", "discord",
  "telegram", "whatsapp", "github", "reddit", "youtube", "near", "tor", "tauri", "mittens", "paws", "openai",
  "claude", "chatgpt", "gemini", "tavily", "kraken", "wazirx", "coindcx",
];

const STOP_WORDS = [
  // English function words and common sentence words that follow the trigger phrases
  "a", "an", "the", "i", "my", "your", "our", "his", "her", "their", "its", "me", "you", "him", "them", "us", "it",
  "this", "that", "these", "those", "here", "there", "what", "when", "where", "which", "who", "whom", "why",
  "how", "is", "am", "are", "was", "were", "be", "been", "being", "do", "does", "did", "have", "has", "had",
  "can", "could", "would", "should", "will", "shall", "may", "might", "must", "not", "no", "yes", "ok", "okay",
  "and", "or", "but", "so", "if", "then", "than", "also", "just", "only", "very", "really", "too", "back",
  "please", "pls", "plz", "thanks", "thank", "hi", "hey", "hello", "sorry", "now", "today", "tomorrow",
  "yesterday", "later", "soon", "again", "all", "any", "some", "every", "each", "both", "none", "nothing",
  "everything", "someone", "anyone", "everyone", "somebody", "anybody", "nobody", "something", "anything",
  "new", "old", "good", "bad", "fine", "great", "sure", "ready", "here", "confused", "lost", "stuck", "worried",
  "scared", "trying", "going", "looking", "using", "asking", "wondering", "not", "still", "done", "busy",
  "happy", "sad", "unable", "able", "afraid", "interested", "curious", "beginner", "newbie", "user", "owner",
  "about", "with", "without", "from", "to", "for", "of", "on", "in", "at", "by", "into", "onto", "over",
  "under", "after", "before", "between", "per", "via", "like", "as", "out", "off", "up", "down",
  // wallet words
  "wallet", "wallets", "account", "accounts", "address", "addresses", "contract", "contracts", "token", "tokens",
  "coin", "coins", "network", "networks", "chain", "chains", "gas", "fee", "fees", "price", "prices", "balance",
  "balances", "transaction", "transactions", "tx", "txs", "transfer", "transfers", "swap", "swaps", "send",
  "pay", "payment", "payments", "money", "funds", "crypto", "nft", "nfts", "defi", "dapp", "dapps", "seed",
  "phrase", "key", "keys", "pin", "password", "approval", "approvals", "allowance", "limit", "limits",
  "schedule", "schedules", "history", "portfolio", "market", "news", "slippage", "bridge", "stake", "staking",
  "scam", "phishing", "airdrop", "app", "settings", "mode", "contact", "contacts", "dollar", "dollars", "rupee",
  "rupees", "rs", "usd", "inr", "eur", "wei", "gwei", "eth", "weth", "usdc", "usdt", "dai", "btc", "wbtc", "link",
  "uni", "matic", "pol", "every", "daily", "weekly", "monthly", "hourly", "day", "week", "month", "year",
  "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday",
  // Hindi / Hinglish function words around "ko / ke / ki / se / ka"
  "mujhe", "mujh", "mere", "mera", "meri", "main", "mai", "mein", "tum", "tumhe", "aap", "aapko", "usko", "isko",
  "unko", "inko", "us", "is", "un", "in", "kis", "kisi", "sab", "sabko", "paise", "paisa", "rupaye", "yeh", "ye",
  "woh", "wo", "jis", "kaun", "kya", "kab", "kaise", "abhi", "aaj", "kal", "ghar", "naam", "ek", "do", "teen",
];

/** Common verbs: "my son learn it", "my friend said" must not make the verb a name. */
const VERBS = [
  "said", "says", "say", "told", "tells", "asked", "asks", "ask", "sent", "sends", "paid", "pays", "owes", "owe",
  "wants", "want", "wanted", "needs", "need", "needed", "learn", "learns", "learned", "know", "knows", "knew",
  "think", "thinks", "thought", "got", "gets", "get", "gave", "gives", "give", "has", "had", "lost", "uses", "use",
  "used", "bought", "buys", "sold", "sells", "lives", "works", "made", "makes", "took", "takes", "came", "comes",
  "went", "goes", "keeps", "kept", "tried", "tries", "likes", "liked", "loves", "invested", "invests", "trades",
  "traded", "holds", "held", "received", "receives", "called", "calls", "should", "could", "would", "can", "will",
  "just", "also", "never", "always", "already", "who", "whose", "and", "or", "but",
];

/**
 * Words that are never a recipient's name, checked before every position rule (intent-mask §4). A closed list,
 * no suffix rule: Lilly, Ally, Shelly and Dolly are names. PLACEHOLDER(tagger-names): until the tagger is retrained.
 */
const NEVER_NAMES = [
  // adverbs and fillers
  "quickly", "fast", "now", "asap", "again", "also", "back", "just", "please", "pls", "kindly",
  // time words
  "today", "tomorrow", "tonight",
  // pronouns and quantifiers
  "me", "us", "all", "everything", "some", "more",
  // money words
  "money", "funds", "crypto", "paise",
  // Hinglish fillers
  "jaldi", "abhi", "fir", "bhi", "sab", "thoda",
  // dialogue actions
  "modify", "change", "edit", "adjust", "revise", "abort", "confirm", "cancel",
];

const NOT_NAMES: ReadonlySet<string> = new Set([...BRANDS, ...STOP_WORDS, ...VERBS, ...NEVER_NAMES]);

/**
 * A recipient phrase that names no one, so it stays visible: a DECISION(public-figures) name ("Vitalik
 * Buterin") or a relation ("my son", "mom"). The caller still masks it when it is a saved contact.
 */
export function namesNoOne(phrase: string): boolean {
  const words = phrase.toLowerCase().replace(/'s$/, "").split(/\s+/).filter(Boolean);
  if (words[0] === "my" || words[0] === "mere" || words[0] === "meri" || words[0] === "mera") words.shift();
  return words.length > 0 && (words.every((w) => PUBLIC_FIGURES.has(w)) || words.every((w) => RELATION_WORDS.has(w)));
}

/** True when a word or phrase is never a name on its own (unless the app knows it as one). */
export function isNotAName(phrase: string): boolean {
  const words = phrase.toLowerCase().replace(/'s$/, "").split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  return words.every(
    (w) => NOT_NAMES.has(w) || RELATION_WORDS.has(w) || PUBLIC_FIGURES.has(w) || VERIFIED_TOKENS.has(w.toUpperCase()) || !/\p{L}/u.test(w),
  );
}

const WORD = String.raw`\p{L}[\p{L}\p{M}'-]*`;

/** Where a known name occurs as a whole word, any case ("rohit", "ROHIT", "rohit ko"). */
function knownNameSpans(raw: string, names: readonly string[]): Span[] {
  const out: Span[] = [];
  for (const n of [...new Set(names.map((x) => x.trim()).filter((x) => x.length >= 2))]) {
    const re = new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegex(n)}(?:'s)?(?![\\p{L}\\p{N}_])`, "giu");
    for (const m of raw.matchAll(re)) out.push([m.index, m.index + m[0].length]);
  }
  return out;
}

interface PositionRule {
  re: RegExp;
  /** Capitalised names only (the phrase is common with ordinary words after it). */
  capital: boolean;
}

/** Group 1 is the name (one or two words). The `d` flag gives its offsets. */
const RULES: readonly PositionRule[] = [
  { re: new RegExp(String.raw`\bmy\s+name\s+is\s+(${WORD}(?:\s+${WORD})?)`, "giud"), capital: false },
  { re: new RegExp(String.raw`\bmera\s+naam\s+(${WORD}(?:\s+${WORD})?)`, "giud"), capital: false },
  { re: new RegExp(String.raw`\bmy\s+(?:${[...RELATION_WORDS].join("|")})(?:'s)?\s+(${WORD}(?:\s+${WORD})?)`, "giud"), capital: false },
  { re: new RegExp(String.raw`(?<![\p{L}\p{N}_])(${WORD})\s+(?:ko|ke|ki|se|ka)\b`, "giud"), capital: false },
  { re: new RegExp(String.raw`\b(?:i\s+am|i'm|im|this\s+is|it's|call\s+me)\s+(${WORD}(?:\s+${WORD})?)`, "giud"), capital: true },
  { re: new RegExp(String.raw`\b(?:to|for|pay|paid|tell|ask|told|asked|from|with|and|owe|owes|thank)\s+(${WORD}(?:\s+${WORD})?)`, "giud"), capital: true },
  { re: new RegExp(String.raw`(?<![\p{L}\p{N}_])(${WORD})'s\b`, "giud"), capital: true },
];

const isCapital = (w: string) => /^\p{Lu}/u.test(w);

/** The leading words of a candidate that can be a name: stop at a non-name word (and at lower case for capital rules). */
function nameWords(cand: string, start: number, capital: boolean): Span | null {
  let end = start;
  let pos = start;
  for (const w of cand.split(/(\s+)/)) {
    if (/^\s+$/.test(w)) {
      pos += w.length;
      continue;
    }
    const bare = w.replace(/'s$/i, "");
    if (isNotAName(bare) || (capital && !isCapital(bare))) break;
    end = pos + bare.length;
    pos += w.length;
  }
  return end > start ? [start, end] : null;
}

const AMOUNT = String.raw`[$₹€£]?\d`;
const TRANSFER_VERB = String.raw`(?:send|transfer|give|pay|bhejo|bhej|bhejdo|bhejna)`;
/**
 * Where a transfer names its recipient. The amount anchors it, so case doesn't matter ("meera" and
 * "Meera" alike); `nameWords` still drops tokens, pronouns, relations and stop words ("send my son 5").
 */
const TRANSFER_RECIPIENT: readonly RegExp[] = [
  // "send meera 0.001 eth", "pay priya $3", "transfer to bob kumar 2 dai"
  new RegExp(String.raw`\b${TRANSFER_VERB}\s+(?:to\s+)?(${WORD}(?:\s+${WORD})?)\s+(?=${AMOUNT})`, "giud"),
  // "send 0.5 eth to meera"
  new RegExp(String.raw`\b${TRANSFER_VERB}\b[^!?\n]*?${AMOUNT}[^!?\n]*?\bto\s+(${WORD}(?:\s+${WORD})?)`, "giud"),
  // "meera ko 0.001 eth bhejo"
  new RegExp(String.raw`(?<![\p{L}\p{N}_])(${WORD})\s+ko\b(?=[^!?\n]*${AMOUNT})`, "giud"),
];

/** Recipient names in a transfer, in text order: for masking (every one) and for the recipient slot (the first). */
export function transferRecipientSpans(raw: string): Span[] {
  const out: Span[] = [];
  for (const re of TRANSFER_RECIPIENT) {
    for (const m of raw.matchAll(re)) {
      const g = m.indices?.[1];
      const span = g ? nameWords(m[1]!, g[0], false) : null;
      if (span) out.push(span);
    }
  }
  return out.sort((a, b) => a[0] - b[0]);
}

function positionSpans(raw: string): Span[] {
  const out: Span[] = [];
  for (const { re, capital } of RULES) {
    for (const m of raw.matchAll(re)) {
      const g = m.indices?.[1];
      if (!g) continue;
      const span = nameWords(m[1]!, g[0], capital);
      if (span) out.push(span);
    }
  }
  return out;
}

/** Adjacent tagger `contact` tokens joined into one span; tokens that are never names dropped. */
function taggerSpans(raw: string, tokens: readonly { start: number; end: number; tag: string }[]): Span[] {
  const out: [number, number][] = [];
  for (const t of tokens) {
    if (t.tag !== "contact" || t.start < 0 || t.end > raw.length || t.start >= t.end) continue;
    const word = raw.slice(t.start, t.end).replace(/'s$/i, "");
    if (isNotAName(word)) continue;
    const last = out[out.length - 1];
    if (last && /^\s+$/.test(raw.slice(last[1], t.start))) last[1] = t.start + word.length;
    else out.push([t.start, t.start + word.length]);
  }
  return out;
}

export interface NameSources {
  /** Address book and session-memory names: masked wherever they appear. */
  knownNames?: readonly string[];
  /** The tagger's tokens over this same text (offsets into it). */
  taggerTokens?: readonly { start: number; end: number; tag: string }[];
  /** This text answers a question that asked for a recipient or a name: a one- or two-word reply is a name. */
  reply?: boolean;
}

const DIALOGUE_WORDS: ReadonlySet<string> = new Set(["yes", "yeah", "yep", "yup", "no", "nope", "nah", "ok", "okay", "sure", "cancel", "confirm", "stop"]);

/**
 * The whole reply as a name ("meera" after "Who should I send it to?"), unless any word is a never-name, a verified
 * token, a relation, a pronoun, a dialogue word, or not a word ("mom", "ETH", "yes", "0x…", "bob.eth" stay visible).
 */
export function replyNameSpan(raw: string): Span | null {
  const m = /^\s*(?:to\s+|for\s+)?(\p{L}[\p{L}\p{M}'-]*(?:\s+\p{L}[\p{L}\p{M}'-]*)?)\s*[.!?]*\s*$/iud.exec(raw);
  const g = m?.indices?.[1];
  if (!m || !g) return null;
  const words = m[1]!.toLowerCase().split(/\s+/);
  if (words.some((w) => isNotAName(w) || DIALOGUE_WORDS.has(w))) return null;
  return [g[0], g[1]];
}

/** Every name span in the user's text. Known names come first, so they win over a shorter rule match. */
export function findNameSpans(raw: string, src: NameSources): Span[] {
  const reply = src.reply ? replyNameSpan(raw) : null;
  return [...knownNameSpans(raw, src.knownNames ?? []), ...taggerSpans(raw, src.taggerTokens ?? []), ...positionSpans(raw), ...transferRecipientSpans(raw), ...(reply ? [reply] : [])];
}
