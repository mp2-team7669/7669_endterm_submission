/**
 * Value extractors for display currency, default network and default account: rules and dictionaries,
 * never the model, so a value cannot be invented. A port of
 * training/src/training/reference/pref_extract.py (copied verbatim from the v1-pref notebook), kept
 * line-for-line comparable: the patterns are Python strings (pyregex.ts), and the full tables come
 * across even where the app supports less. App limits are applied afterwards, in analyze.ts.
 *
 * Pure functions on the raw message text. They never throw on text; where Python would fail
 * (a dictionary lookup missing after İ folding), the match is skipped.
 */
import { escapeRegex, isAlnum, pySplit, pyStrip } from "../intent/normalise/pyre";
import { cpAfter, cpBefore, cpLen, finditer, fullmatch, match, pyInt, pyRe, search, split, sub, type PyMatch } from "./pyregex";

export interface CurrencyValue {
  currency: string;
  also?: string[];
}
export interface NetworkValue {
  network: string;
  chainId: number;
}
export type AccountRefType = "ens" | "address_suffix" | "address" | "index" | "label";
export type AccountScope = "swap" | "send" | "nft" | "defi" | "all";
export interface AccountValue {
  wallet: string | number;
  ref_type: AccountRefType;
  scope: AccountScope;
}

const ADDR_RX = String.raw`(?:0x[a-fA-F0-9]{40}|0x[a-fA-F0-9]{1,40}(?:…|\.{2,3})[a-fA-F0-9]{1,40}|(?:[a-z0-9-]+\.)+eth)`;

export const CURRENCIES: [string, string[]][] = [
  ["INR", ["indian rupees", "indian rupee", "rupees", "rupee", "rupaye", "rupaiye", "inr", "rs.", "rs", "₹"]],
  ["USD", ["us dollars", "us dollar", "american dollars", "dollars", "dollar", "usd", "bucks", "$"]],
  ["EUR", ["euros", "euro", "eur", "€"]],
  ["GBP", ["british pounds", "pounds sterling", "pounds", "pound", "sterling", "gbp", "quid", "£"]],
  ["JPY", ["japanese yen", "yen", "jpy", "¥"]],
  ["AED", ["dirhams", "dirham", "aed"]],
  ["CAD", ["canadian dollars", "canadian dollar", "cad"]],
  ["AUD", ["australian dollars", "australian dollar", "aud"]],
  ["SGD", ["singapore dollars", "singapore dollar", "sgd"]],
  ["CHF", ["swiss francs", "swiss franc", "francs", "chf"]],
  ["CNY", ["chinese yuan", "yuan", "renminbi", "rmb", "cny"]],
  ["KRW", ["korean won", "krw"]],
  ["BRL", ["brazilian real", "reais", "brl"]],
  ["MXN", ["mexican pesos", "mxn"]],
  ["NGN", ["naira", "ngn"]],
];

/** name -> [chainId, aliases]; longest alias wins; testnet/L2 variants listed before their parent. */
export const NETWORKS: [string, number, string[]][] = [
  ["Base Sepolia", 84532, ["base sepolia"]],
  ["Arbitrum Sepolia", 421614, ["arbitrum sepolia", "arb sepolia"]],
  ["Optimism Sepolia", 11155420, ["optimism sepolia", "op sepolia"]],
  ["Sepolia", 11155111, ["sepolia testnet", "sepolia network", "sepolia"]],
  ["Holesky", 17000, ["holesky"]],
  ["Ethereum", 1, ["ethereum mainnet", "eth mainnet", "main net", "mainnet", "ethereum", "l1"]],
  ["Base", 8453, ["base network", "base chain", "base mainnet", "base l2", "base"]],
  ["Arbitrum", 42161, ["arbitrum one", "arbitrum", "arb one", "arb"]],
  ["Optimism", 10, ["optimism", "op mainnet", "op chain"]],
  ["Polygon", 137, ["polygon pos", "polygon", "matic"]],
  ["BNB Chain", 56, ["binance smart chain", "bnb smart chain", "bnb chain", "bsc"]],
  ["Avalanche", 43114, ["avalanche", "avax"]],
  ["Polygon Amoy", 80002, ["polygon amoy", "amoy"]],
  ["Blast", 81457, ["blast"]],
  ["Mantle", 5000, ["mantle"]],
  ["Linea", 59144, ["linea"]],
  ["zkSync", 324, ["zksync era", "zksync"]],
  ["Scroll", 534352, ["scroll"]],
  ["Gnosis", 100, ["gnosis"]],
];
const CHAIN_ID = new Map(NETWORKS.map(([name, id]) => [name, id]));

const OLD_CUE = String.raw`(?:instead of|rather than|other than|in place of|not in|not|than|from|no more|stop(?:\s+(?:showing|defaulting to|using|switching to|landing on))?|away from|off|used to|confused by|tired of|sick of|annoyed by|hate seeing|was on|were on|was using|ending up on|keep ending up on|keep landing on|landing on|currently on|currently using|currently|leave|ditch|drop)`;

/** _alias_rx: every alias, longest first (a stable sort, as Python's), as one case-insensitive alternation. */
function aliasRx(table: [string, string[]][]) {
  const items = table.flatMap(([key, aliases]) => aliases.map((a) => [a, key] as const)).sort((x, y) => cpLen(y[0]) - cpLen(x[0]));
  const alt = items.map(([a]) => (isAlnum([...a][0]!) ? `(?<![A-Za-z0-9])${escapeRegex(a)}(?![A-Za-z0-9])` : escapeRegex(a))).join("|");
  return { rx: pyRe(alt, true), map: new Map(items) };
}
const CUR = aliasRx(CURRENCIES);
const CHAIN = aliasRx(NETWORKS.map(([name, , aliases]) => [name, aliases]));

type Hit = [key: string, s: number, e: number];

function find(t: ReturnType<typeof aliasRx>, text: string, skip?: (m: PyMatch, text: string) => boolean): Hit[] {
  const out: Hit[] = [];
  for (const m of finditer(t.rx, text)) {
    const key = t.map.get(m.text.toLowerCase());
    if (key === undefined) continue; // Python raises KeyError here (only after İ folding)
    if (skip?.(m, text)) continue;
    out.push([key, m.start, m.end]);
  }
  return out;
}

const BASE_WORD = pyRe(String.raw`\s+(?:currency|fee|fees|amount|rate|case|price|token|unit|on|line|it)\b`, true);
/** "base" the chain vs "base currency / base fee / based on". */
function notBaseWord(m: PyMatch, text: string): boolean {
  if (m.text.toLowerCase() !== "base") return false;
  return match(BASE_WORD, text.slice(m.end)) !== null;
}

const OLD_END = pyRe(OLD_CUE + String.raw`\s+(?:the\s+|my\s+|use\s+)?$`, true);
const TO_END = pyRe(String.raw`\s*(?:to|into|->|→)\s*$`);
const TO_WORD = pyRe(String.raw`\s*(?:to|into|->|→)\s*\w`);
const TO_GAP = pyRe(String.raw`\s*(?:to|into|->|→)\s*(?:the\s+)?$`, true);
const VIEW_CUE = pyRe(String.raw`(?:show|display|view|see|use|switch|change|set|make|convert|put|keep|give|list)\b[^.;]{0,50}\s(?:in|to|as|into)\s+(?:the\s+)?$`, true);
const JOIN = pyRe(String.raw`\s*(?:,|and|&|\+|as well as|along with|plus|and also)\s*`, true);
const AS_DEFAULT = pyRe(String.raw`^\s+(?:as|to\s+be)\s+(?:my|the)\s+(?:default|primary)`, true);
const WANT_CUE = pyRe(
  String.raw`(?:back\s+to|i want|i'd like|i prefer|prefer|set|make|switch(?: over)? to|change(?: it)? to|go with|go to|default to|use|pick|choose|select|move to|want)\s+(?:the\s+|my\s+|it\s+to\s+)?$`,
  true,
);

/** Which of several matches is the one the user WANTS? 'INR to USD' -> USD, 'USD instead of INR' -> USD, 'not INR' -> none. */
function pickTarget(text: string, hits: Hit[], cued = false): string[] {
  if (!hits.length) return [];
  const want: string[] = [];
  const seen = new Set<string>();
  const oldKeys = new Set(hits.filter(([, s]) => search(OLD_END, cpBefore(text, s, 28))).map(([k]) => k));
  for (const [key, s, e] of hits) {
    if (oldKeys.has(key)) continue;
    const before = cpBefore(text, s, 28);
    const after = cpAfter(text, e, 14);
    if (search(OLD_END, before)) continue; // marked as the OLD one
    if (match(TO_END, after) || (match(TO_WORD, after) && hits.some(([k2, s2]) => k2 !== key && s2 > e && match(TO_GAP, text.slice(e, s2))))) {
      continue; // 'X to Y': X is the old one
    }
    if (!seen.has(key)) {
      seen.add(key);
      want.push(key);
    }
  }
  const vc = hits.filter(([k, s]) => want.includes(k) && search(VIEW_CUE, cpBefore(text, s, 60)));
  if (vc.length && cued) {
    const keep = vc.map(([k]) => k);
    for (const [k, s] of hits) {
      // 'in INR and USD': a connector right after a cued hit joins it
      const joined = vc.some(([, , e2]) => {
        const gap = s >= e2 ? cpLen(text.slice(e2, s)) : -1;
        return gap >= 0 && gap < 14 && fullmatch(JOIN, text.slice(e2, s));
      });
      if (want.includes(k) && !keep.includes(k) && joined) keep.push(k);
    }
    return keep;
  }
  const asDefault = hits.filter(([k, , e]) => want.includes(k) && search(AS_DEFAULT, cpAfter(text, e, 24))).map(([k]) => k);
  if (asDefault.length) return [...asDefault, ...want.filter((k) => !asDefault.includes(k))];
  const wanted = hits.filter(([k, s]) => want.includes(k) && search(WANT_CUE, cpBefore(text, s, 22))).map(([k]) => k);
  return wanted.length ? [...wanted, ...want.filter((k) => !wanted.includes(k))] : want;
}

export function extractCurrency(text: string): CurrencyValue | null {
  const want = pickTarget(text, find(CUR, text), true);
  if (!want.length) return null;
  const v: CurrencyValue = { currency: want[0]! };
  if (want.length > 1) v.also = want.slice(1);
  return v;
}

const BARE_ETH = pyRe(String.raw`(?<![A-Za-z])eth(?![A-Za-z])`, true);

export function extractNetwork(text: string): NetworkValue | null {
  let hits = find(CHAIN, text, notBaseWord);
  if (!hits.length && search(BARE_ETH, text)) hits = [["Ethereum", 0, 0]]; // bare 'eth' only as a last resort ('make eth my default')
  const want = pickTarget(text, hits);
  if (!want.length) return null;
  return { network: want[0]!, chainId: CHAIN_ID.get(want[0]!)! };
}

// ---------------- default_account ----------------

const DEVICES = "ledger|trezor|metamask|rainbow|coinbase|phantom|safe|gnosis safe|argent|keystone|ellipal|tangem";
const LBL_STOP = new Set(["default", "primary", "new", "other", "another", "that", "this", "same", "current", "my", "the", "a", "an", "usual", "own", "first", "second"]);
const NOT_A_LABEL = new Set(["default", "default account", "default wallet", "account", "wallet", "it", "one", "same", "that", "this", "default one"]);
const ORDINALS: Record<string, number> = { first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6 };

const ENS = pyRe(String.raw`\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.eth\b`, true);
const SUFFIX = pyRe(String.raw`(?:ending|ends|end)\s+(?:in|with|on)\s+(?:0x)?(?P<s>[0-9a-f]{3,6})\b`, true);
const ADDRESS = pyRe(ADDR_RX);
const INDEX = pyRe(
  String.raw`\baccount\s*(?:#|no\.?|number)?\s*(?P<n>\d{1,2})\b|\b(?P<o>\d{1,2})(?:st|nd|rd|th)\s+account\b|\b(?P<w>first|second|third|fourth|fifth|sixth)\s+account\b`,
  true,
);
const W = String.raw`(?P<w>(?:[A-Za-z][\w-]*\s+){0,2}?[A-Za-z][\w-]*)`;
const LABEL_PATTERNS = [
  String.raw`\b(?:default|primary)\s+(?:account|wallet)\s+(?:to|as|=)\s+(?:my\s+|the\s+)` + W + String.raw`(?=\s+(?:as|by|for|from|instead|please|when|unless|whenever|every|everything)\b|\s*[,.!?]|\s*$)`,
  String.raw`\bmake\s+(?:my\s+|the\s+)` + W + String.raw`\s+(?:my|the)\s+(?:default|primary)`,
  String.raw`\b(?:use|using|set|make|switch(?:\s+over)?\s+to|change\s+to|keep|pick|select|go\s+with|default\s+to|from|with|via)\s+(?:my\s+|the\s+)` +
    W +
    String.raw`(?=\s+(?:as|by|for|to\s+be|from|instead|please|when|unless|whenever|every|everything|should|automatically|always)\b|\s*[,.!?]|\s*$)`,
  String.raw`\b(?:i\s+want|want|prefer)\s+(?:my\s+|the\s+)` + W + String.raw`\s+(?:to\s+be|as|to)\b`,
  String.raw`\b(?:my|the)\s+` + W + String.raw`\s+(?:should\s+be|is|to\s+be)\s+(?:selected|the\s+default|my\s+default|default|used|chosen|picked)`,
].map((p) => pyRe(p, true));
const DEVICE_NAMED = pyRe(String.raw`\b(?P<d>` + DEVICES + String.raw`)\b`, true);

const SCOPES: [AccountScope, ReturnType<typeof pyRe>][] = [
  ["swap", pyRe(String.raw`\bswap(?:s|ping)?\b|\btrad(?:e|es|ing)\b`)],
  ["send", pyRe(String.raw`\bsend(?:s|ing)?\b|\bpay(?:ment|ments|ing)?\b|\btransfers?\b`)],
  ["nft", pyRe(String.raw`\bnfts?\b|\bmint(?:s|ing)?\b`)],
  ["defi", pyRe(String.raw`\bdefi\b|\blending\b|\bstaking\b|\byield\b|\bfarm`)],
];

function extractAccountOne(t: string): AccountValue | null {
  let val: string | number | undefined;
  let rt: AccountRefType;
  let span: [number, number];
  let m: PyMatch | null;
  if ((m = search(ENS, t))) [val, rt, span] = [m.text, "ens", m.span()];
  else if ((m = search(SUFFIX, t))) [val, rt, span] = [m.group("s")!, "address_suffix", m.span()];
  else if ((m = search(ADDRESS, t))) [val, rt, span] = [m.text, "address", m.span()];
  else if ((m = search(INDEX, t))) {
    const n = m.group("n") || m.group("o");
    [val, rt, span] = [n ? pyInt(n) : ORDINALS[m.group("w")!.toLowerCase()]!, "index", m.span()];
  } else {
    rt = "label";
    span = [0, 0];
    const cands = LABEL_PATTERNS.flatMap((p) => finditer(p, t));
    for (const c of cands) {
      let w = pySplit(c.group("w")!);
      while (w.length && LBL_STOP.has(w[0]!.toLowerCase()) && !(w.length >= 2 && ["primary", "main"].includes(w[0]!.toLowerCase()) && ["wallet", "account"].includes(w[1]!.toLowerCase()))) {
        w = w.slice(1);
      }
      const lab = w.join(" ");
      if (!w.length || NOT_A_LABEL.has(lab.toLowerCase()) || ["default", "all", "everything", "any"].includes(w[0]!.toLowerCase())) continue;
      [val, span] = [lab, c.span("w")];
      break;
    }
    if (val === undefined) {
      const d = search(DEVICE_NAMED, t);
      if (d) [val, span] = [d.group("d")!, d.span()];
    }
    if (val === undefined) return null;
  }
  const rest = (t.slice(0, span[0]) + " " + t.slice(span[1])).toLowerCase();
  const scope = SCOPES.find(([, rx]) => search(rx, rest))?.[0] ?? "all";
  return { wallet: val, ref_type: rt, scope };
}

const SENTENCE_BREAK = pyRe(String.raw`(?<=[.!?])\s+(?=[A-Z])`);
const EXCEPTION = pyRe(String.raw`^(?:but|however|anything|for\s+\w+\s+transfers|for\s+amounts|on\s+\w+,|when\s+i'?m|whenever\s+i'?m)\b`, true);
const NOT_THIS_ONE = pyRe(String.raw`\bwrong\s+one\b|\bkeep\s+that\s+separate\b`, true);
const PRIORITY = pyRe(String.raw`default|selected|primary|go\s+with|pick|just\s+use|from\s+now\s+on|always|whenever|use\s+(?:my|the)`, true);

export function extractAccount(text: string): AccountValue | null {
  const sents = split(SENTENCE_BREAK, pyStrip(text)).filter((x) => pyStrip(x));
  const main = sents.filter((x) => !match(EXCEPTION, pyStrip(x)) && !search(NOT_THIS_ONE, x));
  const pri = main.filter((x) => search(PRIORITY, x));
  for (const x of [...pri, ...main.filter((y) => !pri.includes(y)), ...sents.filter((y) => !main.includes(y))]) {
    const r = extractAccountOne(x);
    if (r) return r;
  }
  return null;
}

// ---------------- sentences and clauses ----------------

const UNIT_BREAK = pyRe(String.raw`(?<=[.!?])\s+(?=[A-Z0-9])`);
const LEAD = pyRe(String.raw`^(?:also|and also|then|plus|and)\b[,\s]*`, true);
const CLAUSE_BREAK = pyRe(
  String.raw`\s*;\s*|\s+(?:and\s+then|and\s+also|and|also|plus|then)\s+(?=(?:remove|delete|rename|add|save|update|fix|change|send|pay|swap|show|use|set|make)\b)`,
  true,
);

export function sentences(text: string): string[] {
  return split(UNIT_BREAK, pyStrip(text))
    .filter((x) => pyStrip(x))
    .map((x) => sub(LEAD, "", pyStrip(x)));
}

export function splitClauses(text: string): string[] {
  const out: string[] = [];
  for (let sent of split(UNIT_BREAK, pyStrip(text))) {
    sent = sub(LEAD, "", pyStrip(sent));
    for (const part of split(CLAUSE_BREAK, sent)) if (part && pyStrip(part)) out.push(pyStrip(part));
  }
  return out;
}
