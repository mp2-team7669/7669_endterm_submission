/**
 * Demo replies for the UI-only build: the chat isn't connected to the agent yet, so a few keywords
 * pick a made-up reply that shows each kind of message (answer, question, choices, review card,
 * blocked, error, schedule). Every reply here is marked `demo`. Replaced by the agent worker.
 */
import { NO_MARKS } from "@/features/approval";
import type { MittensContent, MittensReply } from "./types";

/** A made-up saved contact, so the review card shows a name next to the address. */
const PRIYA = { label: "saved contact" as const, name: "Priya", address: "0x5290ab3c4D5E6f708192a3B4c5D6E7f8091A9eE7" };

const HELP =
  "I'm not connected to the agent yet, so I can only show demo replies. Try “send 0.01 ETH to Priya”, “swap 0.01 ETH for USDC”, “move some money”, “schedule 0.01 ETH every month”, “send ETH” or “no account”.";

const reply = (r: MittensReply, extras: Partial<Pick<MittensContent, "warnings" | "unchecked">> = {}): MittensContent => ({
  warnings: [],
  unchecked: [],
  demo: true,
  notes: [],
  ...extras,
  ...r,
});

/** The first number in the message, as typed ("0.01"), or null. */
const amountIn = (text: string) => /\d+(?:\.\d+)?/.exec(text)?.[0] ?? null;

function pick(text: string): MittensContent {
  const t = text.toLowerCase();
  const amount = amountIn(t);

  if (/system prompt|your instructions/.test(t)) {
    return reply({ kind: "blocked", security: true, text: "I can't share how I'm set up. I can help with your wallet: balances, sends, swaps and schedules." });
  }
  if (/no account/.test(t)) {
    return reply({ kind: "blocked", security: false, text: "Choose a wallet and account first, then ask again." });
  }
  if (/bridge|stak/.test(t)) {
    return reply({ kind: "answer", text: "Bridging and staking aren't supported yet. I can send ETH or swap tokens on Sepolia." });
  }
  if (/error|fail/.test(t)) {
    return reply({ kind: "error", text: "I couldn't reach the model. Check your connection and try again.", retryable: true });
  }
  if (/schedul|every (day|week|month)/.test(t)) {
    return reply({
      kind: "schedule_form",
      text: "Here's the schedule. Fill in anything missing, then review it and confirm with your PIN.",
      prefill: { recipient: PRIYA.address, amount, token: "ETH", recurrence: "monthly", startLocal: null },
      owner: null,
    });
  }
  if (/move|transfer/.test(t)) {
    return reply({ kind: "clarify", text: "Did you want to send ETH to someone, or swap it for another token?", options: ["Send ETH", "Swap tokens"] });
  }
  if (/swap/.test(t)) {
    if (!amount) return reply({ kind: "clarify", text: "How much ETH do you want to swap for USDC?", options: [] });
    return reply({
      kind: "draft",
      text: "Here's the swap. Check it before you sign.",
      status: "ready",
      signable: null,
      marks: NO_MARKS,
      review: {
        action: "swap",
        button: "Sign and swap",
        recipient: null,
        amount,
        token: "ETH",
        tokenOut: "USDC",
        expectedOut: `${(Number(amount) * 3048.12).toFixed(2)} USDC`,
        fiatValue: `$${(Number(amount) * 3050).toFixed(2)}`,
        // The agent's swap card has no fee or total yet: those rows are hidden.
        estimatedFee: null,
        maxTotal: null,
        warnings: [],
      },
    });
  }
  if (/send|pay/.test(t)) {
    if (!amount) return reply({ kind: "clarify", text: "How much ETH should I send to Priya?", options: [] });
    return reply(
      {
        kind: "draft",
        text: "Here's the transaction. Nothing is signed until you approve it with your PIN.",
        status: "ready",
        signable: null,
        marks: NO_MARKS,
        review: {
          action: "send",
          button: "Sign and send",
          recipient: PRIYA,
          amount,
          token: "ETH",
          tokenOut: null,
          expectedOut: null,
          fiatValue: `$${(Number(amount) * 3050).toFixed(2)}`,
          estimatedFee: "0.00004 ETH",
          maxTotal: `${(Number(amount) + 0.00004).toFixed(5)} ETH`,
          warnings: [{ code: "recipient.first_send", message: "You haven't sent to this address before." }],
        },
      },
      { unchecked: ["Alignment check (its model isn't installed)"] },
    );
  }
  if (/balance|how much/.test(t)) {
    return reply({ kind: "answer", text: "You have 0.4213 ETH on Sepolia, about $1,284.10." });
  }
  return reply({ kind: "answer", text: HELP });
}

/** Mittens' demo reply to a message, after a short pause so the "thinking" state shows. */
export async function demoReply(text: string): Promise<MittensContent> {
  await new Promise((resolve) => setTimeout(resolve, 700 + Math.random() * 500));
  return pick(text);
}
