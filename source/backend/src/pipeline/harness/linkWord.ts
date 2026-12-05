// @pipeline privacy-firewall
/**
 * "link" is both a word ("a payment link", "send me the link") and Chainlink's ticker (LINK, a supported Sepolia token).
 * The tagger and the masker ask this one function which it is, so a payment link is never masked as a token and
 * "swap 1 LINK to ETH" keeps LINK as its token slot.
 *
 * The ticker: typed in capitals ("LINK"), right after an amount ("1 link", "0.5 link"), after "chain", or after a word
 * that trades or prices a token ("swap link", "price of link"). Anything else is the word.
 */
const TRADE_BEFORE = /\b(?:chain|swap|swapping|buy|sell|convert|trade|exchange|price\s+of|worth\s+of|value\s+of)\s*$/i;
const AMOUNT_BEFORE = /(?:^|\s)(?:\d[\d.,]*|one|two|three|four|five|six|seven|eight|nine|ten|half|some|all|my)\s*$/i;

/** Whether `typed` ("link" in any case) is the LINK token, given the text right before it. */
export function isLinkTicker(typed: string, before: string): boolean {
  if (typed.trim() === "LINK") return true;
  const tail = before.slice(-40);
  return AMOUNT_BEFORE.test(tail) || TRADE_BEFORE.test(tail);
}

/** True when the word at `start..end` of `text` is the plain word "link", not the token. */
export function isLinkWord(text: string, start: number, end: number): boolean {
  const typed = text.slice(start, end);
  return typed.trim().toLowerCase() === "link" && !isLinkTicker(typed, text.slice(0, start));
}
