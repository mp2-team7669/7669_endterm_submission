/**
 * Strict, non-colliding parser for managing the user's followed ERC-20 token list from chat.
 * Pure: zero I/O. Returns null for any balance, send, swap, price, alert, reminder, or general
 * question so normal wallet turns are never intercepted.
 */

import type { TokenRequest } from "../../schemas/harness";

/** Both refs null on unfollow / ignore_unlisted: the user said "this token", so the reply asks which one. */
export type TokenAsk = TokenRequest;

const CONFLICT_ACTS =
  /\b(?:balance|balances|price|worth|value|profit|pnl|portfolio|send|sent|transfer|pay|paid|swap|swapped|buy|sell|approve|bridge|withdraw|deposit|schedule|remind|alert|alarm|spending\s+limit|history|tx|transaction|transactions|allowance|gas|fee|fees|contact|contacts|seed|phrase|private\s+key|pin|password|wallet|account)\b/iu;

const EXPLANATION_Q =
  /^\s*(?:how\s+(?:do|does)\b|why\b|explain\b|what\s+(?:is|are)\s+(?:a|an)\b)/iu;

const ADDRESS_RE = /\b(0x[0-9a-fA-F]{40})\b/u;
const STOP_WORDS = new Set(["up", "me", "it", "this", "that", "them", "my", "the", "a", "an", "to", "all", "token", "tokens", "list", "watchlist", "whitelist", "followed", "whitelisted"]);

// "followed" with common typos (folowed, followd); "tokens" also as coins / assets once a tracking word names them.
const FOLLOWED = String.raw`(?:fol{1,2}owe?d|tracked|watched|whitelisted|whitelist)`;
const ITEMS = String.raw`(?:tokens?|coins?|assets?)`;
const LIST_FOLLOWED_PATTERNS: readonly RegExp[] = [
  /^\/tokens?(?:\s+list)?$/iu,
  new RegExp(String.raw`^(?:(?:can|could|would|will)\s+you\s+|please\s+)?(?:what|which)\s+(?:all\s+)?${ITEMS}\s+(?:am\s+i|do\s+i)\s+(?:following|tracking|watching)[.?!]*$`, "iu"),
  new RegExp(String.raw`^(?:(?:can|could|would|will)\s+you\s+|please\s+)?(?:show|list|view|get|display|check|give|what\s+are)\s+(?:me\s+)?(?:all\s+)?(?:the\s+|my\s+)?(?:${FOLLOWED}\s+${ITEMS}(?:\s+list)?|(?:followed|whitelisted|whitelist)?\s*token\s+(?:list|watchlist|whitelist))(?:\s+all)?[.?!]*$`, "iu"),
  new RegExp(String.raw`^(?:how\s+(?:to|can\s+i)\s+(?:get|see|view|show|list)\s+)?(?:all\s+)?(?:the\s+|my\s+)?(?:${FOLLOWED}\s+tokens?|token\s+(?:list|watchlist|whitelist))(?:\s+all)?[.?!]*$`, "iu"),
  // Hinglish: "mere followed tokens dikhao", "kaunse tokens whitelist kiye hain?"
  new RegExp(String.raw`^(?:mere|meri|mera|apne)?\s*${FOLLOWED}\s+${ITEMS}\s+(?:dikhao|dikha\s*do|batao|bata\s*do)[.?!]*$`, "iu"),
  new RegExp(String.raw`^(?:kaunse|kaun\s*se|konse|kon\s*se|kaun\s*kaun\s*se)\s+${ITEMS}\s+(?:follow|track|whitelist|watch)\s+(?:kiye|kar\s+rakhe|kar\s+rahe|ho\s+rahe)\s*(?:hain|hai|he|h)?[.?!]*$`, "iu"),
];

const LIST_UNLISTED_RE =
  /^(?:(?:can|could|would|will)\s+you\s+|please\s+)?(?:(?:show|list|view|get|check|what\s+are|are\s+there|do\s+i\s+have)\s+(?:me\s+)?(?:any\s+|all\s+|the\s+|my\s+)?)?(?:muted|unlisted|hidden|ignored)\s+tokens?(?:\s+(?:right\s+now|list|all))?[.?!]*$|^\/tokens?\s+(?:muted|unlisted)$/iu;

const UNFOLLOW_VERB_RE =
  /^(?:(?:please|can you)\s+)?(?:unfollow|stop\s+(?:following|tracking|watching)|mute|unwhitelist)\s+(?:the\s+|this\s+)?(?:(?:erc-?20\s+)?token\s+)?(0x[0-9a-fA-F]{40}|[A-Za-z][A-Za-z0-9._-]{1,15})(?:\s+token)?(?:\s+from\s+(?:my\s+)?(?:followed\s+tokens?|whitelisted\s+tokens?|token\s+list|watchlist|whitelist))?[.?!]*$|^\/tokens?\s+(?:remove|unfollow|pop)\s+(0x[0-9a-fA-F]{40}|[A-Za-z][A-Za-z0-9._-]{1,15})$/iu;

const REMOVE_WATCHLIST_RE =
  /^(?:please\s+)?(?:remove|pop|drop|delete)\s+(?:the\s+|this\s+)?(?:(?:erc-?20\s+)?token\s+)?(0x[0-9a-fA-F]{40}|[A-Za-z][A-Za-z0-9._-]{1,15})(?:\s+token)?\s+from\s+(?:my\s+)?(?:followed\s+tokens?|whitelisted\s+tokens?|token\s+list|watchlist|whitelist)[.?!]*$/iu;

const IGNORE_UNLISTED_RE =
  /^(?:please\s+)?(?:ignore|dismiss|clear|hide)\s+(?:the\s+|this\s+)?(?:unlisted|muted)\s+(?:token\s+)?(0x[0-9a-fA-F]{40}|[A-Za-z][A-Za-z0-9._-]{1,15})(?:\s+token)?[.?!]*$|^\/tokens?\s+(?:ignore|dismiss)\s+(0x[0-9a-fA-F]{40}|[A-Za-z][A-Za-z0-9._-]{1,15})$/iu;

const FOLLOW_START_RE =
  /^(?:please\s+)?(follow|track|watch|monitor|whitelist|add)\s+(.+?)[.?!]*$|^\/tokens?\s+(?:add|follow)\s+(.+?)$/iu;

const WATCHLIST_SUFFIX_RE = /\s+(?:to|on|into)\s+(?:my\s+)?(?:followed\s+tokens?|whitelisted\s+tokens?|token\s+list|watchlist|whitelist)$/iu;

// "unfollow this token" / "ignore this unlisted token": no token named, but clearly about one, so ask which.
const NAMES_TOKEN = /\btokens?\b/iu;

const norm = (s: string) => s.normalize("NFKC").replace(/\s+/gu, " ").trim();

function splitRef(ref: string): { address: string | null; symbol: string | null } {
  if (/^0x[0-9a-fA-F]{40}$/u.test(ref)) return { address: ref, symbol: null };
  return STOP_WORDS.has(ref.toLowerCase()) ? { address: null, symbol: null } : { address: null, symbol: ref };
}

function parseFollowBody(verb: string, bodyRaw: string): TokenAsk | null {
  const hasWatchlistTarget = WATCHLIST_SUFFIX_RE.test(bodyRaw);
  // Generic "add ..." requires an explicit watchlist destination so it never steals unrelated phrasing.
  if (verb.toLowerCase() === "add" && !hasWatchlistTarget) return null;

  let rest = bodyRaw.replace(WATCHLIST_SUFFIX_RE, "").trim();
  const addrMatch = ADDRESS_RE.exec(rest);
  const address = addrMatch ? addrMatch[1]! : null;
  if (addrMatch) rest = `${rest.slice(0, addrMatch.index)} ${rest.slice(addrMatch.index + addrMatch[0].length)}`.trim();

  let decimals: number | null = null;
  const decPatterns = [/\bdecimals?\s*[:=]?\s*(\d{1,2})\b/iu, /\b(\d{1,2})\s*decimals?\b/iu];
  for (const re of decPatterns) {
    const dm = re.exec(rest);
    if (dm) {
      const n = Number(dm[1]);
      if (!Number.isInteger(n) || n < 0 || n > 36) return null;
      decimals = n;
      rest = `${rest.slice(0, dm.index)} ${rest.slice(dm.index + dm[0].length)}`.trim();
      break;
    }
  }

  let symbol: string | null = null;
  const symMatch = /\b(?:as|symbol|named|called)\s*[:=]?\s*([A-Za-z][A-Za-z0-9._-]{0,15})\b/iu.exec(rest);
  if (symMatch) {
    symbol = symMatch[1]!;
    rest = `${rest.slice(0, symMatch.index)} ${rest.slice(symMatch.index + symMatch[0].length)}`.trim();
  }

  // Strip benign connector words and optional "erc-20 token" prefix/suffix; anything unexpected left over aborts.
  rest = rest
    .replace(/\b(?:the|this|an?|erc-?20|tokens?|with|and|symbol)\b/giu, " ")
    .replace(/[(),:=]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();

  if (!address && !symbol && /^[A-Za-z][A-Za-z0-9._-]{1,15}$/u.test(rest) && !STOP_WORDS.has(rest.toLowerCase())) {
    symbol = rest;
    rest = "";
  }

  if (rest !== "" || (!address && !symbol)) return null;
  return { kind: "follow", address, symbol, decimals };
}

/** Parses an unambiguous followed/unlisted token-list command, or returns null for the normal turn. */
export function parseTokenRequest(raw: string): TokenAsk | null {
  const t = norm(raw);
  if (!t || t.length > 300 || /[;\n]/u.test(t) || EXPLANATION_Q.test(t) || CONFLICT_ACTS.test(t)) return null;

  if (LIST_FOLLOWED_PATTERNS.some((re) => re.test(t))) return { kind: "list_followed" };
  if (LIST_UNLISTED_RE.test(t)) return { kind: "list_unlisted" };

  const unfollow = UNFOLLOW_VERB_RE.exec(t) ?? REMOVE_WATCHLIST_RE.exec(t);
  if (unfollow) {
    const ref = splitRef(unfollow[1] ?? unfollow[2]!);
    return ref.address || ref.symbol || NAMES_TOKEN.test(t) ? { kind: "unfollow", ...ref } : null;
  }

  const ignore = IGNORE_UNLISTED_RE.exec(t);
  if (ignore) {
    const ref = splitRef(ignore[1] ?? ignore[2]!);
    return ref.address || ref.symbol || NAMES_TOKEN.test(t) ? { kind: "ignore_unlisted", ...ref } : null;
  }

  const follow = FOLLOW_START_RE.exec(t);
  if (follow) return parseFollowBody(follow[1] ?? "follow", follow[2] ?? follow[3]!);

  return null;
}
