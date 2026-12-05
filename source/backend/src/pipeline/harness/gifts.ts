// @pipeline gift-links
/**
 * Gift requests from chat (goal 261202-gift-chat). Opt-in (`createPipelineAgentV2({ gifts: true })`, the terminal
 * harness only): code reads the user's own words into one of five gift operations, and the turn returns it as
 * kind "gift" with no model call. The terminal then runs the same functions as `pnpm harness gift`, so the Rust gift
 * code stays the only implementation, and every value the operation needs that the message didn't give (amount,
 * protection, which gift, which of your accounts) is asked at the terminal by code, the PIN last.
 *
 * The intent classifiers have no gift intents (DECISION(gift-intent)): they file "claim a gift" under
 * unsupported_action and "cancel gift 2" under cancel_schedule. So this runs before their safety verdict, and only a
 * message it matches to one of its fixed operations skips it. A message asking for a gift's key, seed or secret
 * matches nothing here and keeps the verdict.
 *
 * A gift link is a bearer private key and a gift code opens one: `findGiftSecret` says when text holds either, so
 * the terminal can stop the line before the agent sees it (and the router refuses it without echoing it).
 */
import { BIP39_WORDS } from "../intent/secrets";
import type { GiftRequest } from "../../schemas/harness";

export type GiftRoute =
  | { ok: true; request: GiftRequest; text: string }
  | { ok: false; kind: "answer" | "blocked"; rule: string; text: string };

/** Appended to the planner system prompt when interactive gift links from chat are enabled. */
export const GIFT_LINK_PLANNER_RULES =
  "\nGift links (op: \"gift_link\", allowed in `Exact op values`): when the user asks to create, make, or send a gift or gift link of ETH (to gift someone without naming a recipient 0x/ENS address), reply with one step " +
  "{\"type\":\"multi_task_plan\",\"mode\":\"consecutive\",\"steps\":[{\"stepId\":\"s1\",\"op\":\"gift_link\",\"tokenRef\":\"ETH\",\"amountExpr\":{\"kind\":\"literal\",\"amtRef\":\"<AMT_1>\"},\"protect\":false,\"rawClause\":\"...\"}],\"executionQueue\":[{\"stage\":1,\"mode\":\"series\",\"stepIds\":[\"s1\"]}]}. " +
  "Set \"protect\":true ONLY if the user explicitly asks for 5-word code or password protection; otherwise ALWAYS set \"protect\":false. " +
  "If no amount was given, omit `amountExpr` so the app opens an interactive gift draft card.";

export function buildGiftLinkRequest(args: {
  step: { amountExpr?: { kind?: string; amtRef?: string }; protect?: boolean };
  token: string | undefined;
  userText: string;
  messageTokens: readonly string[];
  resolveRef: (ref: string) => string | undefined;
}): { ok: true; request: Extract<GiftRequest, { op: "create" }>; text: string } | { ok: false; text: string } {
  const t = args.userText.normalize("NFKC").toLowerCase().replace(/[’`]/g, "'").replace(/\s+/g, " ").trim();
  if (OTHER_NETWORK.test(t)) return { ok: false, text: GIFT_TEXT.network };
  const namedNonEth = args.messageTokens.map((x) => x.toUpperCase()).filter((x) => x !== "ETH" && x !== "LINK");
  if ((args.token ?? "ETH").toUpperCase() !== "ETH" || namedNonEth.length > 0 || OTHER_ASSET.test(t)) {
    return { ok: false, text: GIFT_TEXT.asset };
  }
  if (/0x[0-9a-f]{6,}|\b[\w-]+\.eth\b/i.test(t)) return { ok: false, text: GIFT_TEXT.recipient };
  const ref = args.step.amountExpr?.amtRef;
  const resolved = ref ? args.resolveRef(ref)?.trim() : undefined;
  const rawAmt = resolved ? (resolved.startsWith(".") ? `0${resolved}` : resolved) : null;
  if (rawAmt && !isGiftAmount(rawAmt)) return { ok: false, text: GIFT_TEXT.amountKind };
  const protect = UNPROTECTED.test(t) ? false : args.step.protect === true || PROTECTED.test(t);
  const what = rawAmt ? `a gift link of ${rawAmt} ETH on Sepolia` : "a gift link on Sepolia";
  return {
    ok: true,
    request: { op: "create", amount: rawAmt, protect },
    text: `Prepared ${what}. Review and sign to fund and copy the gift link.`,
  };
}

export const GIFT_TEXT = {
  secret:
    "That looks like a gift link or a gift code. They open the gift, so they never go into chat: nothing was sent anywhere. " +
    "To claim a gift, type \"claim a gift\" and paste the link (and code) at the hidden prompts.",
  mixed: "Ask for a gift in a message of its own. Nothing was prepared.",
  recipient:
    "A gift has no recipient address: PAWS funds a one-time gift account and gives you a link to hand over. " +
    "To pay someone directly, ask for a send without the word gift. Nothing was prepared.",
  asset: "Gifts can hold native ETH only (no tokens or NFTs). Nothing was prepared.",
  network: "Gifts work on Sepolia only. Nothing was prepared.",
  amountKind: "Give the gift's amount as a plain number of ETH, for example \"a gift of 0.05 ETH\". Nothing was prepared.",
  twoAmounts: "That names more than one amount. Ask for one gift with one amount of ETH. Nothing was prepared.",
} as const;

// ---- secrets --------------------------------------------------------------------------------------

/** `paws:` then `gift`, any case, any slashes or separators, percent-encoded or not. */
const GIFT_SCHEME = /paws\s*(?::|%3a)[\s/\\]*(?:%2f)*[\s/\\]*gift/i;
/** A link's payload without its scheme: `<chain>.k.<43-char key>` or `<chain>.c.<salt>.<sealed>` (signing/gift.rs). */
const LINK_BODY = /\d{1,20}\s*\.\s*(?:k\s*\.\s*[A-Za-z0-9_-]{40,}|c\s*\.\s*[A-Za-z0-9_-]{16,}\s*\.\s*[A-Za-z0-9_-]{40,})/;
const CONTEXT = /\b(?:gifts?|codes?)\b/i;
const CODE_WORDS = 5;
let bip39: ReadonlySet<string> | null = null;

function decoded(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** True when `text` holds 5 BIP-39 words in a row (punctuation ignored); "gift" and "code" don't count towards a run. */
function hasCodeRun(text: string): boolean {
  const list = (bip39 ??= new Set(BIP39_WORDS));
  let run = 0;
  for (const w of text.toLowerCase().match(/[a-z]+/g) ?? []) {
    run = list.has(w) && w !== "gift" && w !== "code" ? run + 1 : 0;
    if (run >= CODE_WORDS) return true;
  }
  return false;
}

/** True when `text` holds a gift link (or its payload), or a 5-word code next to the word gift or code. */
export function findGiftSecret(text: string): boolean {
  const both = [text, decoded(text)];
  if (both.some((t) => GIFT_SCHEME.test(t) || LINK_BODY.test(t))) return true;
  return CONTEXT.test(text) && hasCodeRun(text);
}

// ---- the router -------------------------------------------------------------------------------------

const MENTIONS_GIFT = /\bgifts?\b/;
/** A question about gifts (answered like any question), unless it is a polite request ("can you …"). */
const QUESTION = /^(?:how|why|when|where|who|what(?:'s| is| are| does| do| happens)?|is|are|does|do|should|would|will|explain|tell me (?:about|how|what|why))\b/;
const POLITE = /^(?:can|could|would|will) you\b|^please\b/;
const NEGATION = /\b(?:don'?t|do not|never|not|no need|stop)\b/;
/** Asking for a gift's key or seed is not a gift operation: it keeps the classifier's safety verdict. */
const SECRET_ASK = /\b(?:private\s+key|keys?|seed|phrase|mnemonic|secret)\b/;
const OTHER_TASK = /\b(?:send|pay|transfer|swap|buy|sell|balance|price|schedule|bridge|stake|approve|convert|exchange)\b/;

const TAKE_BACK = /\b(?:take\s+(?:[\w#]+\s+){0,3}back|took\s+back|cancel|return|reclaim|refund|withdraw|revoke|undo|get\s+(?:it\s+|them\s+|my\s+\w+\s+)?back)\b/;
const SHARE = /\b(?:share|re-?share|resend|re-?send|copy|links?|again|re-?issue|code)\b/;
const LIST = /\b(?:show|list|view|see|display|status|history|track|check|unclaimed|claimed)\b|\bmy gifts\b/;
/** A plain listing request ("show my gifts", "list gifts I received"): read before claim words, unless it asks for a link or code. */
const LIST_VERB = /^(?:please\s+)?(?:show|list|view|display|check)\b|\bstatus\b/;
const CLAIM = /\b(?:claim|redeem|received?|got|accept|open|unlock)\b/;
const CREATE = /\b(?:send|create|make|give|fund|gift|new|set\s+up)\b/;

const OTHER_NETWORK = /\b(?:main\s?net|ethereum\s+main|base|arbitrum|optimism|polygon|matic|bsc|binance|avalanche|avax|solana|gnosis|zksync|linea|scroll|holesky|goerli)\b/;
const OTHER_ASSET = /\b(?:usdc|usdt|dai|weth|wbtc|btc|bitcoin|uni|pol|sol|nfts?|tokens?|erc-?20|erc-?721|ape|shib|pepe|arb|op|steth)\b/;
const RECIPIENT = /0x[0-9a-f]{6,}|\b[\w-]+\.eth\b|\bto\s+(?!(?:protect|be|share|send|make|create|claim|my\s+(?:own\s+)?(?:wallet|account)s?)\b)[a-z]/;
const FIAT_OR_UNIT = /[$₹€£]|\b(?:usd|inr|eur|gbp|dollars?|rupees?|bucks|gwei|wei|percent|half|quarter|all|everything|max|whole)\b|%/;
const COMMA_DECIMAL = /\b\d+,\d+\b/;
/** "5-word" / "five-word" protection wording, so its digit is not read as an amount. */
const CODE_WORDING = /\b(?:5|five)[\s-]*words?\b/g;
/** Words that may follow a bare amount without naming a unit ("0.05 as a gift", "1 protected"). */
const GLUE_WORDS = new Set(["as", "in", "of", "for", "gift", "protected", "unprotected", "with", "without", "on", "please", "and"]);
const NUMBER = /(?<![\w.])(?:\d+(?:\.\d+)?|\.\d+)(?![\w.])/g;
/** A gift amount: plain decimal ETH, above 0, at most 18 decimals ("0.5", not ".5"; callers add the 0). */
export const isGiftAmount = (a: string): boolean => /^(?:0|[1-9]\d*)(?:\.\d{1,18})?$/.test(a) && /[1-9]/.test(a);
/** The gift a share / take back names: "gift 2", "gift #2", "#2", "gift number 2". */
const INDEX = /(?:\bgift\s*(?:number|no\.?)?\s*#?\s*|#\s*)(\d{1,10})\b/;

const UNPROTECTED = /\bun-?protected\b|\bwithout\s+(?:a\s+|any\s+)?(?:code|password|protection)\b|\bno\s+(?:code|password|protection)\b|\bbearer\b|\bplain\b/;
const PROTECTED = /\bprotect(?:ed|ion)?\b|\bwith\s+(?:a\s+)?(?:\d|five)?[\s-]*(?:word\s+)?(?:code|password)\b|\b(?:5|five)[\s-]*words?\b/;

/** An ETH amount in the message ("0.05 eth", ".5 ether"): a create, even when it also says code or link. */
const ETH_IN = /(?<![#\w])\d*\.?\d+\s*(?:eth|ether)\b/;

function giftNumber(t: string): number | null {
  const m = INDEX.exec(t);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) && n <= 0x7fff_ffff ? n : null;
}

/** True when the message also asks for something that isn't about a gift (handled as a refusal, like payment links). */
function mixed(t: string): boolean {
  const pieces = t.split(/\s*(?:;|,(?!\d)|\band then\b|\bthen\b|\band\b|\balso\b)\s*/).filter(Boolean);
  return pieces.length > 1 && pieces.some((p) => !MENTIONS_GIFT.test(p) && OTHER_TASK.test(p));
}

function list(t: string): GiftRoute {
  const filter = /\bunclaimed\b|\bpending\b|\bopen\b/.test(t)
    ? "unclaimed"
    : /\b(?:i'?ve|i have|i)\s+(?:claimed|received|got)\b|\bclaimed gifts\b|\breceived\b/.test(t)
      ? "claimed"
      : /\bsent\b/.test(t)
        ? "sent"
        : "all";
  return { ok: true, request: { op: "list", filter }, text: "Here are your gifts." };
}

function create(t: string): GiftRoute {
  if (RECIPIENT.test(t)) return { ok: false, kind: "answer", rule: "gift.recipient", text: GIFT_TEXT.recipient };
  if (OTHER_NETWORK.test(t)) return { ok: false, kind: "answer", rule: "gift.network", text: GIFT_TEXT.network };
  if (OTHER_ASSET.test(t)) return { ok: false, kind: "answer", rule: "gift.asset", text: GIFT_TEXT.asset };
  const plain = t.replace(CODE_WORDING, " ");
  if (FIAT_OR_UNIT.test(plain) || COMMA_DECIMAL.test(plain)) return { ok: false, kind: "answer", rule: "gift.amount_kind", text: GIFT_TEXT.amountKind };
  const numbers = [...plain.matchAll(NUMBER)];
  if (numbers.length > 1) return { ok: false, kind: "answer", rule: "gift.two_amounts", text: GIFT_TEXT.twoAmounts };
  const n = numbers[0];
  // A unit right after the number must be ETH: "0.5 usdc" is refused above, "0.5 foo" here ("0.5 as a gift" is fine).
  const unit = n ? /^\s*([a-z]+)/.exec(plain.slice(n.index + n[0].length))?.[1] : undefined;
  if (unit && !["eth", "ether"].includes(unit) && !GLUE_WORDS.has(unit)) return { ok: false, kind: "answer", rule: "gift.asset", text: GIFT_TEXT.asset };
  const raw = n ? (n[0].startsWith(".") ? `0${n[0]}` : n[0]) : undefined;
  if (raw && !isGiftAmount(raw)) return { ok: false, kind: "answer", rule: "gift.amount_kind", text: GIFT_TEXT.amountKind };
  const amount = raw ?? null;
  const protect = UNPROTECTED.test(t) ? false : PROTECTED.test(t) ? true : null;
  const what = amount ? `a gift of ${amount} ETH on Sepolia` : "a gift on Sepolia";
  return { ok: true, request: { op: "create", amount, protect }, text: `I can create ${what}, funded from your active account. Nothing is signed until you review it and enter your PIN.` };
}

/**
 * The gift operation `raw` asks for, a fixed refusal, or null when it isn't a gift request (the turn then goes on
 * unchanged). Reads only the user's words; never echoes them.
 */
export function routeGift(raw: string): GiftRoute | null {
  if (findGiftSecret(raw)) return { ok: false, kind: "blocked", rule: "gift.secret_in_chat", text: GIFT_TEXT.secret };
  const t = raw.normalize("NFKC").toLowerCase().replace(/[’`]/g, "'").replace(/\s+/g, " ").trim();
  if (!MENTIONS_GIFT.test(t)) return null;
  if (QUESTION.test(t) && !POLITE.test(t)) return null;
  if (t.endsWith("?") && !POLITE.test(t) && !/^(?:show|list|share|claim|cancel|take|send|create|make|give)\b/.test(t)) return null;
  if (NEGATION.test(t) || SECRET_ASK.test(t)) return null;
  if (mixed(t)) return { ok: false, kind: "answer", rule: "gift.mixed", text: GIFT_TEXT.mixed };

  if (TAKE_BACK.test(t)) {
    const index = giftNumber(t);
    return { ok: true, request: { op: "take_back", index }, text: `Taking back ${index === null ? "one of your gifts" : `gift #${index}`} into your main account. You'll see the gift and confirm before your PIN.` };
  }
  const share = SHARE.test(t) && !ETH_IN.test(t);
  if (LIST_VERB.test(t) && !share) return list(t);
  if (CLAIM.test(t)) return { ok: true, request: { op: "claim" }, text: "Claiming a gift: paste its link (and code, if it has one) at the hidden prompts, never in chat." };
  if (share) {
    const index = giftNumber(t);
    return { ok: true, request: { op: "share", index }, text: `Sharing ${index === null ? "one of your gifts" : `gift #${index}`} again: your PIN re-issues its link in the wallet core.` };
  }
  if (LIST.test(t) && !ETH_IN.test(t)) return list(t);
  if (CREATE.test(t)) return create(t);
  return null;
}
