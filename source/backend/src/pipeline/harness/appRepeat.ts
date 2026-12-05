// @pipeline decider
/**
 * "Send the same as last time" and "pay Anirudh my usual", resolved by code before any model sees the message
 * (app only). The values come from the wallet's own recorded payments (recipient, amount, token), never from a
 * model and never from outside the device. The message is rewritten into the explicit request the user would have
 * typed ("Send 0.001 ETH to Anirudh"), so everything after it (masking, slot checks, policy, the review card and the
 * PIN) treats it like any typed send. Nothing is signed here, and the reply says which payment it used.
 *
 * Anything unclear (no history, a tie, a second contact in the message, a value already typed) is left alone: the
 * turn handles the message as before, and asks the user when something is missing.
 */
import { isAddress } from "../../chain/encoding";
import { VERIFIED_TOKENS } from "./mask";

/** A recorded payment, as much as this needs. */
export interface PastPayment {
  /** Recipient address; none for payments recorded before the app kept recipients. */
  to?: string | undefined;
  /** Decimal string, e.g. "0.001". */
  amount: string;
  token: string;
  status: "confirmed" | "pending" | "failed";
  /** Unix ms. */
  at: number;
}

export interface SavedContact {
  name: string;
  address: string;
}

export interface Repeat {
  /** The explicit request to run the turn on. */
  text: string;
  /** What was used, for the line under the reply. */
  note: string;
}

export const REPEAT_RULE = "repeat.from_history";

const MAX_CHARS = 140;
const ACT = /\b(?:send|pay|transfer|repeat|again|same|usual)\b/i;
const REPEAT_LAST = /\b(?:same\s+(?:as\s+)?(?:last\s+time|before|earlier|again|one)|(?:as|like)\s+(?:last\s+time|before|earlier)|repeat\s+(?:my\s+|the\s+)?(?:last|previous)\s+(?:payment|send|transfer|one)|(?:send|pay)\s+(?:it\s+|that\s+)?again|(?:do\s+)?(?:that|it)\s+again)\b/i;
const USUAL = /\b(?:my\s+usual|the\s+usual|as\s+usual|as\s+always|usual\s+amount)\b/i;
/** A value the user already typed (a number or an address): nothing to resolve. */
const TYPED_VALUE = /\d|0x[0-9a-f]{4}/i;
/** Payments to the same person needed before "my usual" without a name picks someone. */
const USUAL_MIN = 3;

const plain = (s: string) => /^\d+(?:\.\d+)?$/.test(s) && Number(s) > 0;
const usable = (p: PastPayment): p is PastPayment & { to: string } =>
  p.status !== "failed" && p.to !== undefined && isAddress(p.to) && plain(p.amount) && VERIFIED_TOKENS.has(p.token.toUpperCase());

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The saved contacts the message names (whole words, any case). */
function named(text: string, contacts: readonly SavedContact[]): SavedContact[] {
  return contacts.filter((c) => new RegExp(`(?<![\\p{L}\\p{N}])${escape(c.name)}(?![\\p{L}\\p{N}])`, "iu").test(text));
}

const mostCommon = <T>(items: readonly T[], key: (t: T) => string): { item: T; count: number; tie: boolean } | null => {
  const counts = new Map<string, { item: T; count: number }>();
  for (const i of items) {
    const k = key(i);
    const c = counts.get(k);
    if (c) c.count += 1;
    else counts.set(k, { item: i, count: 1 });
  }
  const sorted = [...counts.values()].sort((a, b) => b.count - a.count);
  const top = sorted[0];
  return top ? { ...top, tie: sorted[1]?.count === top.count } : null;
};

/** A cheap check on the words alone, so the wallet's history is read only for messages that may be repeats. */
export const asksRepeat = (text: string): boolean => {
  const m = text.trim();
  return m.length > 0 && m.length <= MAX_CHARS && !TYPED_VALUE.test(m) && ACT.test(m) && (REPEAT_LAST.test(m) || USUAL.test(m));
};

export function resolveRepeat(text: string, payments: readonly PastPayment[], contacts: readonly SavedContact[]): Repeat | null {
  const message = text.trim();
  if (message.length === 0 || message.length > MAX_CHARS || TYPED_VALUE.test(message) || !ACT.test(message)) return null;
  const last = REPEAT_LAST.test(message);
  const usual = USUAL.test(message);
  if (!last && !usual) return null;

  const mine = payments.filter(usable).sort((a, b) => b.at - a.at);
  const people = named(message, contacts);
  if (people.length > 1) return null;
  const nameOf = (address: string) => contacts.find((c) => c.address.toLowerCase() === address.toLowerCase())?.name;

  let pick: (PastPayment & { to: string }) | undefined;
  let how: string;
  if (people[0]) {
    const theirs = mine.filter((p) => p.to.toLowerCase() === people[0]!.address.toLowerCase());
    if (usual) {
      const common = mostCommon(theirs, (p) => `${p.amount} ${p.token.toUpperCase()}`);
      if (!common || common.count < 2 || common.tie) return null;
      pick = common.item;
      how = `your usual payment to ${people[0].name}`;
    } else {
      pick = theirs[0];
      how = `your last payment to ${people[0].name}`;
    }
  } else if (usual) {
    const common = mostCommon(mine, (p) => p.to.toLowerCase());
    if (!common || common.count < USUAL_MIN || common.tie) return null;
    const theirs = mine.filter((p) => p.to.toLowerCase() === common.item.to.toLowerCase());
    const amount = mostCommon(theirs, (p) => `${p.amount} ${p.token.toUpperCase()}`);
    if (!amount || amount.tie) return null;
    pick = amount.item;
    how = "your usual payment";
  } else {
    pick = mine[0];
    how = "your last payment";
  }
  if (!pick) return null;

  const token = pick.token.toUpperCase();
  const to = nameOf(pick.to) ?? pick.to;
  return { text: `Send ${pick.amount} ${token} to ${to}`, note: `Using ${how}: ${pick.amount} ${token} to ${to}. Nothing is sent until you approve it.` };
}
