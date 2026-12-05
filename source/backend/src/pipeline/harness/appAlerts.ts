// @pipeline price-alerts
/**
 * Price alerts in the app's chat (goal 261130-price-alerts), app only, before the turn. prefs/alerts.ts
 * has read what the message asks; this answers with fixed lines and, for a create / delete / move, a card.
 * Nothing is saved here: the card's Confirm comes back through `confirmAlertCard`, which checks the
 * values again before Rust (commands/price_alerts.rs) checks them a third time and saves.
 * Nothing here reaches a model.
 */
import type { FxRates } from "../../market/schema";
import type { Platform, PriceAlert } from "../../platform/types";
import { ALERT_TOKENS, type AlertAsk, type AlertDirection } from "../prefs/alerts";

export const ALERT_RULE = "alert.from_chat";

/** What a card will do when the user confirms it. The label is the card's only text. */
export type AlertCardAction =
  | { action: "create"; token: string; direction: AlertDirection; threshold: string; currency: "USD" | "INR"; label: string }
  | { action: "delete"; alertId: string; label: string }
  | { action: "move"; alertId: string; direction: AlertDirection; threshold: string; label: string };

export interface AlertsDeps {
  alerts: NonNullable<Platform["priceAlerts"]>;
  prices: Pick<Platform["prices"], "get"> & Partial<Pick<Platform["prices"], "rates">>;
}

const THRESHOLD = /^(?:0|[1-9]\d{0,11})(?:\.\d{1,8})?$/u;

/** "$1,500" / "₹1,30,000" / "$0.99": the threshold as the user would write it. */
export function money(value: string, currency: string): string {
  const n = Number(value);
  const whole = Number.isInteger(n);
  return new Intl.NumberFormat(currency === "INR" ? "en-IN" : "en-US", { style: "currency", currency, minimumFractionDigits: whole ? 0 : 2, maximumFractionDigits: whole ? 0 : 8 }).format(n);
}

const describe = (a: { token: string; direction: string; threshold: string; currency: string }) => `${a.token} ${a.direction} ${money(a.threshold, a.currency)}`;

export const alertLines = {
  open: "Alerts are checked while PAWS is open.",
  none: "You have no price alerts.",
  noneFor: (token: string) => `You have no price alert for ${token}.`,
  list: (alerts: PriceAlert[]) => ["Your price alerts:", ...alerts.map((a, i) => `${i + 1}. ${describe(a)}`), "Alerts are checked while PAWS is open."].join("\n"),
  whichDelete: (alerts: PriceAlert[]) => [...alerts.map((a, i) => `${i + 1}. ${describe(a)}`), "Which one? Say “delete alert 2”."].join("\n"),
  whichMove: (alerts: PriceAlert[]) => [...alerts.map((a, i) => `${i + 1}. ${describe(a)}`), "Which one? Say “move alert 2 to 1400”."].join("\n"),
  noNumber: (n: number, count: number) => `There's no alert ${n}: you have ${count === 1 ? "1 alert" : `${count} alerts`}.`,
  movePrice: "Move it to which price? For example “move my ETH alert to 1400”.",
  moveCurrency: (cur: string) => `That alert is in ${cur}. Give the new price in ${cur}, or delete it and create a new one.`,
  askPrice: (token: string) => `At what price? For example “alert me if ${token} drops below 1500”.`,
  pct: "I can set alerts at a fixed price for now, not for % moves. Try “alert me if ETH drops below 1500”.",
  tradeRefused: "I can't buy, sell or send automatically when a price moves. I can alert you at a price instead: try “alert me if ETH drops below 1500”.",
  tradeOffer: "I can't trade automatically, but I can alert you so you decide then.",
  noPrice: (token: string, level: string) => `I can't read ${token}'s price right now, so I can't tell whether ${level} is above or below it. Say “below ${level}” or “above ${level}”.`,
  atPrice: (token: string, level: string) => `${token} is at ${level} right now. Say “below ${level}” or “above ${level}”.`,
  confirmCreate: "Create this alert?",
  confirmDelete: "Delete this alert?",
  confirmMove: "Move this alert?",
  created: (a: { token: string; direction: string; threshold: string; currency: string }) => `Done. I'll notify you when ${a.token} goes ${a.direction} ${money(a.threshold, a.currency)}. Alerts are checked while PAWS is open.`,
  deleted: "Deleted.",
  moved: (a: { token: string; direction: string; threshold: string; currency: string }) => `Moved: ${describe(a)}.`,
  gone: "That alert isn't active any more, so nothing changed.",
  expired: "That card expired or was already used, so nothing changed. Ask again.",
  failed: "That didn't work, so nothing changed.",
  unavailable: "Price alerts aren't available here.",
} as const;

/** The token's price now in `currency`, or null (no fresh price, or no rate for INR). */
async function priceNow(prices: AlertsDeps["prices"], token: string, currency: string): Promise<number | null> {
  const snap = await prices.get().catch(() => null);
  const sym = token === "WETH" ? "ETH" : token;
  const p = snap?.prices.find((x) => x.symbol === sym);
  const usd = p && p.usd !== null && !p.stale ? Number(p.usd) : null;
  if (usd === null || !(usd > 0)) return null;
  if (currency === "USD") return usd;
  const fx: FxRates | null = prices.rates ? await prices.rates(currency).catch(() => null) : null;
  const rate = fx?.rates[currency];
  return rate && rate > 0 ? usd * rate : null;
}

/** Which alert a delete / move means: by number, else by token, else the only one. */
function pick(list: PriceAlert[], index: number | null, token: string | null): { one: PriceAlert } | { line: string; many?: PriceAlert[] } {
  if (index !== null) return list[index - 1] ? { one: list[index - 1]! } : { line: list.length ? alertLines.noNumber(index, list.length) : alertLines.none };
  const mine = token ? list.filter((a) => a.token === token) : list;
  if (mine.length === 1) return { one: mine[0]! };
  if (mine.length === 0) return { line: token ? alertLines.noneFor(token) : alertLines.none };
  return { line: "", many: mine };
}

/** The reply to an alert message: a fixed line, and a card when something would change. Never throws. */
export async function alertReply(ask: AlertAsk, deps: AlertsDeps): Promise<{ line: string; card: AlertCardAction | null }> {
  try {
    switch (ask.kind) {
      case "pct":
        return { line: alertLines.pct, card: null };
      case "trade_refused":
        return { line: alertLines.tradeRefused, card: null };
      case "ask_price":
        return { line: ask.trade ? `${alertLines.tradeOffer} ${alertLines.askPrice(ask.token)}` : alertLines.askPrice(ask.token), card: null };
      case "list": {
        const list = await deps.alerts.list();
        return { line: list.length ? alertLines.list(list) : alertLines.none, card: null };
      }
      case "delete": {
        const p = pick(await deps.alerts.list(), ask.index, ask.token);
        if ("one" in p) return { line: alertLines.confirmDelete, card: { action: "delete", alertId: p.one.id, label: `Delete: ${describe(p.one)}` } };
        return { line: p.many ? alertLines.whichDelete(p.many) : p.line, card: null };
      }
      case "move": {
        const p = pick(await deps.alerts.list(), ask.index, ask.token);
        if (!("one" in p)) return { line: p.many ? alertLines.whichMove(p.many) : p.line, card: null };
        if (ask.price === null) return { line: alertLines.movePrice, card: null };
        if (ask.currency !== p.one.currency) return { line: alertLines.moveCurrency(p.one.currency), card: null };
        const to = { ...p.one, direction: p.one.direction as AlertDirection, threshold: ask.price };
        return { line: alertLines.confirmMove, card: { action: "move", alertId: p.one.id, direction: to.direction, threshold: to.threshold, label: `${describe(p.one)} → ${describe(to)}` } };
      }
      case "create": {
        let direction = ask.direction;
        if (direction === "cross") {
          const now = await priceNow(deps.prices, ask.token, ask.currency);
          const level = money(ask.price, ask.currency);
          if (now === null) return { line: alertLines.noPrice(ask.token, level), card: null };
          if (now === Number(ask.price)) return { line: alertLines.atPrice(ask.token, level), card: null };
          direction = Number(ask.price) < now ? "below" : "above";
        }
        const a = { token: ask.token, direction, threshold: ask.price, currency: ask.currency };
        const label = `Alert when ${describe(a)}`;
        return { line: ask.trade ? `${alertLines.tradeOffer} ${alertLines.confirmCreate}` : alertLines.confirmCreate, card: { action: "create", ...a, label } };
      }
    }
  } catch {
    return { line: alertLines.failed, card: null };
  }
}

/** The card's values, checked again (they were made by code, but cards cross the worker boundary). */
function stillValid(c: AlertCardAction): boolean {
  if (c.action === "delete") return /^[0-9a-f]{32}$/u.test(c.alertId);
  const ok = (["below", "above"] as const).includes(c.direction) && THRESHOLD.test(c.threshold) && Number(c.threshold) > 0;
  if (c.action === "move") return ok && /^[0-9a-f]{32}$/u.test(c.alertId);
  return ok && (ALERT_TOKENS as readonly string[]).includes(c.token) && (c.currency === "USD" || c.currency === "INR");
}

/** Confirm on an alert card: checks the values again, then Rust saves (and checks them once more). */
export async function confirmAlertCard(c: AlertCardAction, alerts: AlertsDeps["alerts"]): Promise<{ ok: boolean; line: string }> {
  if (!stillValid(c)) return { ok: false, line: alertLines.failed };
  try {
    if (c.action === "create") {
      const a = await alerts.create(c.token, c.direction, c.threshold, c.currency);
      return { ok: true, line: alertLines.created(a) };
    }
    if (c.action === "delete") return (await alerts.delete(c.alertId)) ? { ok: true, line: alertLines.deleted } : { ok: false, line: alertLines.gone };
    const moved = await alerts.update(c.alertId, c.direction, c.threshold);
    return moved ? { ok: true, line: alertLines.moved(moved) } : { ok: false, line: alertLines.gone };
  } catch (e) {
    // Rust's own fixed messages (e.g. the 20-alert cap) are shown; anything else gets the fixed line.
    const msg = e instanceof Error ? e.message : typeof e === "object" && e !== null && "message" in e ? String((e as { message: unknown }).message) : "";
    return { ok: false, line: /^(You already have 20|Price alerts are|An alert is|Use a price above)/u.test(msg) ? msg : alertLines.failed };
  }
}
