// @pipeline price-alerts
/**
 * Stage 2 of the price-alert trigger (goal 261130-price-alerts): the chat-intent model has said the message is
 * about a price alert (or a conditional trade); code decides whether it can act, and reads the values from the
 * user's own words. Pure: no I/O. Null means "not ours": the message goes to the turn, as before.
 *
 *   question ("how do price alerts work")         → null (the turn explains)
 *   list / delete / move phrase about alerts       → list | delete | move
 *   a token and a price code can read              → create (trade: true when it asks for a buy / sell / ...)
 *   a % move ("drops 10%")                         → pct (not in v1: a fixed line)
 *   a token and a direction word, but no number    → ask_price
 *   a trade word but nothing to alert on           → trade_refused
 *   anything else                                  → null
 */
import { CHAT_INTENT_MARGIN, type ChatIntent } from "./classify";

export const ALERT_TOKENS = ["ETH", "WETH", "USDC", "USDT", "DAI"] as const;
export type AlertToken = (typeof ALERT_TOKENS)[number];
export type AlertDirection = "below" | "above";

export type AlertAsk =
  /** `price` is an exact decimal string in `currency`; "cross" = "hits / reaches / at": the direction is decided from the current price. */
  | { kind: "create"; token: AlertToken; direction: AlertDirection | "cross"; price: string; currency: "USD" | "INR"; trade: boolean }
  | { kind: "pct"; token: AlertToken }
  | { kind: "ask_price"; token: AlertToken; trade: boolean }
  | { kind: "trade_refused" }
  | { kind: "list" }
  /** Which alert: by its number in the list, else by token, else the only one. */
  | { kind: "delete"; index: number | null; token: AlertToken | null }
  | { kind: "move"; index: number | null; token: AlertToken | null; price: string | null; currency: "USD" | "INR" }

const SYMBOL: Record<string, AlertToken> = { eth: "ETH", ether: "ETH", ethereum: "ETH", weth: "WETH", usdc: "USDC", usdt: "USDT", dai: "DAI" };
const TOKEN = /\b(eth|ether|ethereum|weth|usdc|usdt|dai)\b/iu;
const BELOW = /\b(?:below|bellow|under|less than|lower than|falls?|fell|drops?|drpos|dips?|crash(?:es)?|tanks?|neeche|niche|gire|gir jaye|down to)\b|</iu;
const ABOVE = /\b(?:above|over|more than|higher than|upar|ooper|exceeds?|rises?|pumps?|goes up)\b|>/iu;
const CROSS = /\b(?:hits?|reach(?:es)?|touch(?:es)?|cross(?:es)?|at|pe|par|pahunch\w*|aaye|aa jaye)\b/iu;
const PCT = /\d\s*(?:%|percent\b|pc\b)/iu;
const QUESTION = /^\s*(?:how|what is|what are|what's a|why|explain|kya hota|kaise)\b/iu;
const ALERT_WORD = /\balerts?\b|\balarms?\b/iu;
const LIST = /\b(?:show|list|view|see|what|which|dikhao|batao)\b/iu;
const DELETE = /\b(?:delete|remove|cancel|stop|clear|hata\w*|band kar\w*)\b/iu;
const MOVE = /\b(?:move|change|update|edit|shift|set it to|make it)\b/iu;
const TRADE = /\b(?:buy|sell|swap|send|transfer|purchase|bech\w*|kharid\w*|le lena|lelo)\b/iu;
const INDEX = /\b(?:alert|number|no\.?|#)\s*#?(\d{1,2})\b|#(\d{1,2})\b/iu;
// A number with its unit: ₹ / $ / rs before, k / lakh after, a currency word after.
const NUM = /(₹|\$|\brs\.?\s*|\binr\s*)?(\d{1,3}(?:,\d{2,3})+|\d+(?:\.\d+)?)\s*(k\b|lakhs?\b|lacs?\b)?\s*(\$|dollars?\b|usd\b|bucks\b|rs\b|rupees?\b|inr\b)?/giu;

const norm = (s: string) => s.normalize("NFKC").replace(/\s+/gu, " ").trim();

/** "1.3" × 10^5 → "130000", exactly (no floating point): moves the decimal point. Null for non-decimals. */
export function scaleDecimal(num: string, zeros: number): string | null {
  if (!/^\d+(?:\.\d+)?$/u.test(num)) return null;
  const [int, frac = ""] = num.split(".");
  const point = int!.length + zeros;
  const digits = (int! + frac).padEnd(point, "0");
  const whole = digits.slice(0, point).replace(/^0+(?=\d)/u, "");
  const rest = digits.slice(point).replace(/0+$/u, "");
  return rest ? `${whole}.${rest}` : whole;
}

/** The first price in the text (after the token if there is one): exact decimal and currency, or null. */
export function readPrice(text: string): { price: string; currency: "USD" | "INR" } | null {
  const t = norm(text).toLowerCase();
  const at = TOKEN.exec(t);
  const rest = at ? t.slice(at.index + at[0].length) : t;
  const inrWord = /\b(?:rupees?|inr|rs)\b|₹|\blakhs?\b|\blacs?\b/iu.test(t);
  for (const m of rest.matchAll(NUM)) {
    const [, before, raw, mult, after] = m;
    const num = raw!.replace(/,/gu, "");
    const zeros = !mult ? 0 : mult.startsWith("k") ? 3 : 5;
    const price = scaleDecimal(num, zeros);
    if (!price || Number(price) <= 0) continue;
    // whole words only: "dollars" ends in "rs" but is not rupees
    const usd = before === "$" || /^(?:\$|dollars?|usd|bucks)$/iu.test(after ?? "");
    const inr = !usd && ((before !== undefined && /^(?:₹|rs\.?|inr)$/iu.test(before.trim())) || /^(?:rs|rupees?|inr)$/iu.test(after ?? "") || (mult !== undefined && /^la/iu.test(mult)) || inrWord);
    return { price, currency: inr ? "INR" : "USD" };
  }
  return null;
}

const tokenOf = (t: string): AlertToken | null => {
  const m = TOKEN.exec(t);
  return m ? SYMBOL[m[1]!.toLowerCase()]! : null;
};

/** What the message asks of alerts, or null when it isn't ours (see the header). */
export function readAlert(raw: string, intent: ChatIntent | null): AlertAsk | null {
  if (!intent || (intent.label !== "price_alert" && intent.label !== "conditional_trade") || intent.margin < CHAT_INTENT_MARGIN) return null;
  const t = norm(raw);
  if (!t || t.length > 300 || QUESTION.test(t)) return null;
  const token = tokenOf(t);
  const trade = TRADE.test(t);
  if (ALERT_WORD.test(t) && !trade) {
    const im = INDEX.exec(t);
    const index = im ? Number(im[1] ?? im[2]) : null;
    if (DELETE.test(t)) return { kind: "delete", index, token };
    if (MOVE.test(t)) {
      const p = readPrice(t.replace(INDEX, " "));
      return { kind: "move", index, token, price: p?.price ?? null, currency: p?.currency ?? "USD" };
    }
    if (LIST.test(t) && !readPrice(t)) return { kind: "list" };
  }
  if (!token) return trade && intent.label === "conditional_trade" ? { kind: "trade_refused" } : null;
  if (PCT.test(t)) return { kind: "pct", token };
  const p = readPrice(t);
  if (p) {
    const direction = BELOW.test(t) ? "below" : ABOVE.test(t) ? "above" : "cross";
    return { kind: "create", token, direction, price: p.price, currency: p.currency, trade };
  }
  if (BELOW.test(t) || ABOVE.test(t) || CROSS.test(t)) return { kind: "ask_price", token, trade };
  return trade && intent.label === "conditional_trade" ? { kind: "trade_refused" } : null;
}
