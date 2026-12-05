// @pipeline decider
/**
 * Answers "did my payment to X go through", "how many payments did I make to X" and "show my transactions"
 * from the wallet's own records, in code, with fixed wording. No model is involved, so nothing in the answer
 * can be invented: every name, amount and status comes from a recorded transaction.
 */
export interface PaidTx {
  hash: string;
  /** Recipient address, when the app recorded it (older transactions have none). */
  to?: string | undefined;
  /** Decimal string, e.g. "0.001"; empty when unknown. */
  amount: string;
  token: string;
  status: "confirmed" | "pending" | "failed";
  /** Unix ms. */
  timestamp: number;
}

export type TxQuestion = "count" | "status" | "list";

/** What the user is asking, from their own words. */
export function txQuestionOf(text: string): TxQuestion {
  if (/\b(?:how\s+many|how\s+much|number\s+of|count|total)\b/i.test(text)) return "count";
  if (/\b(?:go(?:ne)?\s+through|went\s+through|confirm(?:ed|ation)?|succe(?:ss|ed|eded)|arriv(?:e|ed)|pending|fail(?:ed)?|status|complete[d]?|land(?:ed)?|stuck)\b/i.test(text)) return "status";
  return "list";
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

/** "0.003 ETH + 5 USDC" for the payments whose amount is known. */
function totals(txs: readonly PaidTx[]): string {
  const sums = new Map<string, bigint>();
  for (const t of txs) {
    const u = toUnits(t.amount);
    if (u !== null) sums.set(t.token, (sums.get(t.token) ?? 0n) + u);
  }
  return [...sums].map(([token, u]) => `${fromUnits(u)} ${token}`).join(" + ");
}

const when = (ms: number) => (ms > 0 ? new Date(ms).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }) : "");
const amountOf = (t: PaidTx) => (t.amount ? `${t.amount} ${t.token}` : t.token);
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export interface TxAnswerInput {
  question: TxQuestion;
  txs: readonly PaidTx[];
  /** The person asked about, when the message names one. */
  recipient?: { name: string; address: string } | undefined;
  /** Name of a saved contact for an address. */
  nameOf: (address: string) => string | undefined;
  limit?: number;
}

export function answerTx(i: TxAnswerInput): string {
  const sorted = [...i.txs].sort((a, b) => b.timestamp - a.timestamp);
  if (i.recipient) {
    const who = i.recipient.name;
    const mine = sorted.filter((t) => t.to?.toLowerCase() === i.recipient!.address.toLowerCase());
    if (mine.length === 0) {
      const unknown = sorted.some((t) => !t.to);
      return `I found no payment to ${who} in this wallet's history.${unknown ? " Older payments were saved without a recipient, so I can't tell where those went." : ""}`;
    }
    const last = mine[0]!;
    if (i.question === "count") {
      const by = (s: PaidTx["status"]) => mine.filter((t) => t.status === s).length;
      const parts = [`${by("confirmed")} confirmed`, ...(by("pending") ? [`${by("pending")} pending`] : []), ...(by("failed") ? [`${by("failed")} failed`] : [])];
      const sum = totals(mine.filter((t) => t.status !== "failed"));
      return `You have made ${plural(mine.length, "payment", "payments")} to ${who} (${parts.join(", ")})${sum ? `, ${sum} in total` : ""}. The last one was ${amountOf(last)} on ${when(last.timestamp)}.`;
    }
    if (i.question === "status") {
      const state =
        last.status === "confirmed"
          ? "went through: it is confirmed on the network"
          : last.status === "pending"
            ? "has not been confirmed yet: it is still pending"
            : "did not go through: it failed or was dropped, so check your balance before trying again";
      return `Your latest payment to ${who} (${amountOf(last)}, ${when(last.timestamp)}) ${state}.`;
    }
    const lines = mine.slice(0, i.limit ?? 5).map((t) => `• ${amountOf(t)} (${t.status}, ${when(t.timestamp)})`);
    return `Payments to ${who}:\n${lines.join("\n")}`;
  }
  if (sorted.length === 0) return "No transactions recorded yet.";
  if (i.question === "count") return `This wallet has ${plural(sorted.length, "recorded transaction", "recorded transactions")}.`;
  const label = (t: PaidTx) => (t.to ? ` to ${i.nameOf(t.to) ?? `${t.to.slice(0, 8)}...`}` : "");
  if (i.question === "status") {
    const t = sorted[0]!;
    return `Your latest transaction${label(t)} (${amountOf(t)}, ${when(t.timestamp)}) is ${t.status.toUpperCase()}.`;
  }
  const lines = sorted.slice(0, i.limit ?? 5).map((t) => `• ${amountOf(t)}${label(t).replace(" to ", " → ")} (${t.status}, ${when(t.timestamp)})`);
  return `Last ${plural(lines.length, "transaction", "transactions")}:\n${lines.join("\n")}`;
}
