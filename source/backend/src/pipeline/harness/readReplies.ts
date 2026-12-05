// @pipeline decider
/**
 * The code-written replies of the read fast path (turnV2 runDeterministicFastPath) that need care:
 * a balance that wasn't read, and the status of a payment. Pure: the caller loads the data (RealData)
 * and resolves names (the address book). Nothing here guesses: an unread balance is never "0", and a
 * payment whose details weren't saved is never matched to a recipient.
 */
import type { Leaf } from "../../schemas/intent";
import type { BalanceRead, V2Transaction, V2TxStatus } from "./realData";

export interface ReadReply {
  text: string;
  rule: string;
  /** The reply asks the user to pick (several matching payments); their answer goes to the planner. */
  clarify?: true;
  /** Saved contacts near a mistyped name ("Rohna"): each the user's own message with the name corrected. */
  clarifyOptions?: { intent: Leaf; prompt: string }[];
}

/** Why a balance can't be shown; null when it was read. `what` names the balance ("ETH balance", "token balances"). */
export function unreadBalanceText(accountName: string, read: BalanceRead, what: string): string | null {
  if (read.status === "ok") return null;
  switch (read.reason) {
    case "account_unavailable":
      return "No wallet account is available, so no balance could be read.";
    case "not_read":
      return `The network isn't available right now, so the ${what} of ${accountName} wasn't read. Please try again.`;
    case "rpc_failed":
      return `I couldn't read the ${what} of ${accountName} right now (the network request failed), so I can't say what it holds. Please try again.`;
  }
}

const STATUS_TEXT: Record<V2TxStatus, string> = {
  confirmed: "went through (confirmed on-chain)",
  pending: "is still pending (not in a block yet)",
  failed: "failed (it was reverted on-chain)",
  dropped: "was dropped and never included in a block",
  replaced: "was replaced by another transaction with the same nonce",
  unknown: "has an unknown status",
};

const short = (hex: string) => `${hex.slice(0, 10)}…`;

/** One transaction as a history line; `nameOf` gives a saved contact's name for an address. */
export function txLine(t: V2Transaction, nameOf: (address: string) => string | undefined): string {
  const head = `• [${t.status.toUpperCase()}]`;
  if (t.type === null) return `${head} ${short(t.hash)} (no details saved)`;
  const to = t.to ? ` to ${nameOf(t.to) ?? `${t.to.slice(0, 6)}…${t.to.slice(-4)}`}` : "";
  const verb = { send: "Sent", swap: "Swapped", approve: "Approved", receive: "Received" }[t.type];
  return `${head} ${verb} ${t.amount} ${t.token}${t.type === "send" || t.type === "approve" ? to : ""} · ${short(t.hash)}`;
}

function paymentText(t: V2Transaction, recipient: string): string {
  return `Your payment of ${t.amount} ${t.token} to ${recipient} ${STATUS_TEXT[t.status]} (hash ${short(t.hash)}).`;
}

/** "Did my payment to Rahul go through?": the payments whose saved recipient is `address`. */
export function statusToRecipient(txs: readonly V2Transaction[], name: string, address: string): ReadReply {
  const matches = txs.filter((t) => t.type === "send" && t.to?.toLowerCase() === address.toLowerCase());
  const first = matches[0];
  if (first && matches.length === 1) return { text: paymentText(first, name), rule: "fast_path.tx_status_recipient" };
  if (matches.length > 1) {
    const lines = matches.slice(0, 5).map((t) => `• ${t.amount} ${t.token}, ${t.status}, hash ${short(t.hash)}`);
    return {
      text: `You have ${matches.length} payments to ${name}. Which one do you mean?\n${lines.join("\n")}`,
      rule: "fast_path.tx_status_several",
      clarify: true,
    };
  }
  const undetailed = txs.filter((t) => t.type === null).length;
  if (undetailed > 0) {
    return {
      text: `I can't find a payment to ${name} among the transactions PAWS has details for. ${undetailed} transaction(s) have no saved recipient, so I can't tell whether one of them was to ${name}.`,
      rule: "fast_path.tx_status_recipient_unknown",
    };
  }
  return { text: `There is no payment to ${name} in this wallet's history.`, rule: "fast_path.tx_status_none" };
}

/**
 * "Did my payment go through?" / "is my last transaction confirmed?": the newest payment, or the newest
 * transaction of any kind. A newer transaction without saved details could be the payment, so the
 * answer is then that the status can't be determined; nothing is picked by guess.
 */
export function latestStatus(txs: readonly V2Transaction[], paymentOnly: boolean): ReadReply {
  for (const t of txs) {
    if (!paymentOnly) return { text: `Your latest transaction (${short(t.hash)}) ${STATUS_TEXT[t.status]}.`, rule: "fast_path.tx_status_latest" };
    if (t.type === null) {
      return {
        text: "I can't determine the status of your latest payment: the most recent transaction has no saved details, so I can't tell whether it was a payment.",
        rule: "fast_path.tx_status_undetermined",
      };
    }
    if (t.type === "send") return { text: `Your latest payment, ${t.amount} ${t.token}, ${STATUS_TEXT[t.status]} (hash ${short(t.hash)}).`, rule: "fast_path.tx_status_latest_payment" };
  }
  return { text: paymentOnly ? "There are no payments in this wallet's history." : "No transactions recorded yet.", rule: "fast_path.tx_status_none" };
}

const SCALE = 18;
const toUnits = (d: string): bigint | null => {
  if (!/^\d+(?:\.\d+)?$/.test(d)) return null;
  const [whole = "0", frac = ""] = d.split(".");
  return BigInt(whole) * 10n ** BigInt(SCALE) + BigInt(frac.padEnd(SCALE, "0").slice(0, SCALE));
};
const fromUnits = (u: bigint): string => {
  const whole = u / 10n ** BigInt(SCALE);
  const frac = (u % 10n ** BigInt(SCALE)).toString().padStart(SCALE, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : `${whole}`;
};
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function totals(txs: readonly V2Transaction[]): string {
  const sums = new Map<string, bigint>();
  for (const t of txs) {
    if (!t.token) continue;
    const u = toUnits(t.amount);
    if (u !== null) sums.set(t.token, (sums.get(t.token) ?? 0n) + u);
  }
  return [...sums].map(([token, u]) => `${fromUnits(u)} ${token}`).join(" + ");
}

/** True when the user is asking for a count or total ("how many payments...", "total sent..."). */
export function isTxCountQuestion(text: string): boolean {
  return /\b(?:how\s+many|how\s+much|number\s+of|count|total)\b/i.test(text);
}

/** Answers "how many payments did I make to Rahul?" or "how many transactions do I have?" from recorded rows. */
export function txCountReply(
  txs: readonly V2Transaction[],
  opts: { recipient?: { name: string; address: string } | undefined; paymentOnly?: boolean } = {},
): ReadReply {
  if (opts.recipient) {
    const who = opts.recipient.name;
    const mine = txs.filter((t) => t.type === "send" && t.to?.toLowerCase() === opts.recipient!.address.toLowerCase());
    if (mine.length === 0) {
      const undetailed = txs.filter((t) => t.type === null).length;
      if (undetailed > 0) {
        return {
          text: `I can't find a payment to ${who} among the transactions PAWS has details for. ${undetailed} transaction(s) have no saved recipient, so I can't tell whether one of them was to ${who}.`,
          rule: "fast_path.tx_count_recipient_unknown",
        };
      }
      return { text: `There is no payment to ${who} in this wallet's history.`, rule: "fast_path.tx_count_none" };
    }
    const counts = (["confirmed", "pending", "failed", "dropped", "replaced", "unknown"] as const)
      .map((s) => [s, mine.filter((t) => t.status === s).length] as const)
      .filter(([, n]) => n > 0)
      .map(([s, n]) => `${n} ${s}`);
    const sum = totals(mine.filter((t) => t.status === "confirmed" || t.status === "pending"));
    const last = mine[0]!;
    return {
      text: `You have made ${plural(mine.length, "payment", "payments")} to ${who} (${counts.join(", ")})${sum ? `, ${sum} in total` : ""}. The latest was ${last.amount} ${last.token} (${last.status}, hash ${short(last.hash)}).`,
      rule: "fast_path.tx_count_recipient",
    };
  }
  if (txs.length === 0) {
    return { text: opts.paymentOnly ? "There are no payments in this wallet's history." : "No transactions recorded yet.", rule: "fast_path.tx_count_none" };
  }
  if (opts.paymentOnly) {
    const sends = txs.filter((t) => t.type === "send");
    const undetailed = txs.filter((t) => t.type === null).length;
    if (sends.length === 0 && undetailed > 0) {
      return {
        text: `I can't count your payments: ${undetailed} transaction(s) have no saved details, so I can't tell which ones were payments.`,
        rule: "fast_path.tx_count_undetermined",
      };
    }
    const sum = totals(sends.filter((t) => t.status === "confirmed" || t.status === "pending"));
    return {
      text: `You have made ${plural(sends.length, "payment", "payments")}${sum ? ` (${sum} in total)` : ""}.${undetailed > 0 ? ` (${undetailed} older transaction(s) have no saved details.)` : ""}`,
      rule: "fast_path.tx_count_payments",
    };
  }
  return { text: `This wallet has ${plural(txs.length, "recorded transaction", "recorded transactions")}.`, rule: "fast_path.tx_count" };
}
