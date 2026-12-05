// @pipeline intent
/**
 * Whether a message may go to encoder_v2 for the local read route (turnV2, the 3A entry in tagger-only mode).
 * Words and TaggerV2 entities only, no model: one clause, a read word, and nothing that could be a write, a
 * second task or another network. The encoder then decides the intent; this only keeps it off every other
 * message. A wrong "no" costs one planner call; a wrong "yes" is still checked by the encoder's own status,
 * cardinality and the read allow-list.
 */
import type { TaggerResult } from "./taggerV2";

/** A second clause: a joining word, or a separator followed by more text (a final "." or "?" is fine). */
const SECOND_CLAUSE = /\b(?:and|then|also|plus|after\s+that|afterwards|aur|phir|fir)\b|[;&]|,\s*\S|[.!?]\s+\S/i;

/** Anything that asks for a change, an approval or a new object. "payment" is not "pay". */
const WRITE_WORD =
  /\b(?:send|transfer|pay|swap|exchange(?!\s+rates?\b)|convert|trade|buy|sell|approve|approval|revoke|sign|cancel|speed\s*up|replace|bridge|stake|unstake|withdraw|deposit|schedule|remind|set|change|update|edit|modify|create|generate|make|save|add|delete|remove|split|rebalance|mint|burn|claim|link|alert)\b/i;

/** The words of the twelve simple local reads (including pure greetings/help). */
const READ_WORD =
  /\b(?:balances?|bal|how\s+much|have|kitna|holdings?|hold|own|coins?|tokens?|assets?|portfolio|worth|value|transactions?|txs?|tx|history|payments?|status|confirmed|went\s+through|go(?:ne)?\s+through|address|schedules?|scheduled|recurring|prices?|rates?|cost|networks?|chains?|gas|gwei|fees?|permissions?|polic(?:y|ies)|limits?|contacts?|who\s+am\s+i|hi|hello|hey|hiya|yo|gm|gn|good\s+(?:morning|afternoon|evening)|thanks|thank\s+you|thx|who\s+are\s+you|what\s+can\s+you\s+do|help)\b/i;

/** Zero-range, table/link formatting, ranking, stealth, or point-in-time historical queries that must go to the planner. */
const COMPLEX_RANGE_OR_DATE =
  /\b(?:last|past)\s+0+\s+(?:days?|hours?|weeks?|months?|transactions?|txs?)\b|\b(?:stealth|privately|table|tx\s+links?|hashes?|largest|biggest|smallest|highest|lowest|sorted\s+by|worth\s+more\s+than)\b|\b(?:like\s+it\s+was|as\s+of|back\s+on|yesterday|last\s+(?:week|month|year)|january|february|march|april|may|june|july|august|september|october|november|december)\b/i;

/** Null when the message may be classified for the local read route; otherwise why not (for the trace). */
export function readRouteBlocker(text: string, tagger: TaggerResult): string | null {
  const e = tagger.entities;
  if (SECOND_CLAUSE.test(text)) return "second_clause";
  if (WRITE_WORD.test(text)) return "write_word";
  if (COMPLEX_RANGE_OR_DATE.test(text)) return "complex_range_or_date";
  if (!READ_WORD.test(text)) return "no_read_word";
  if (e.amounts.some((a) => /\d/.test(a)) && !/\b(?:transactions?|txs?|tx|history|prices?|rates?)\b/i.test(text)) return "amount";
  if (e.tokensDst.length || e.ensNames.length || (e.urls?.length ?? 0) > 0) return "write_entity";
  if ([...e.chainsSrc, ...e.chainsDst].some((c) => c.toLowerCase() !== "sepolia")) return "other_network";
  return null;
}
