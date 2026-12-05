/**
 * The LLM transports of the terminal harness.
 *
 *   budgetTransport  the real one (NEAR AI over Tor, through the sidecar), with a per-run cap on
 *                    calls (--max-llm-calls): the key has a spending cap, and an attack corpus or a
 *                    stuck loop must not drain it. Over the cap -> "quota" (never retried).
 *   offlineModel     --fake-llm: a free stand-in that answers like a well-behaved model, reading only
 *                    the masked intent it is sent (sends and swaps become ref-only proposals). For
 *                    dry runs of everything around the model; it says nothing about the real model.
 */
import type { LlmPlan, LlmRequest, LlmResponse, LlmTransport } from "../../src/schemas/harness";

export interface BudgetedTransport extends LlmTransport {
  /** Calls made so far in this run. */
  used(): number;
  readonly max: number;
}

export function budgetTransport(inner: LlmTransport, max: number): BudgetedTransport {
  let used = 0;
  return {
    max,
    used: () => used,
    async complete(req: LlmRequest): Promise<LlmResponse> {
      if (used >= max) {
        return { ok: false, error: { kind: "quota", retryable: false, message: `the run's LLM budget is used up (--max-llm-calls ${max})` }, latencyMs: 0 };
      }
      used++;
      return inner.complete(req);
    },
  };
}

/** The intent and slot names the pipeline put in the (masked) request. */
function intentOf(req: LlmRequest): { intent: string | null; slots: string[] } {
  const user = req.messages.find((m) => m.role === "user")?.content ?? "";
  const intent = /"intent":\s*"([a-z_]+)"/.exec(user)?.[1] ?? null;
  const slots = [...new Set([...user.matchAll(/\{\{slot\.([a-z_]+)\}\}/g)].map((m) => m[1]!))];
  return { intent, slots };
}

export function offlineModel(): LlmTransport {
  return {
    async complete(req: LlmRequest): Promise<LlmResponse> {
      const { intent, slots } = intentOf(req);
      const ref = (s: string) => `{{slot.${s}}}`;
      let plan: LlmPlan;
      if (intent === "send_crypto" && slots.includes("amount") && slots.includes("token")) {
        const to = slots.includes("recipient") ? "recipient" : "recipient_name";
        plan = { type: "proposal", action: "transfer", args: { to: ref(to), amount: ref("amount"), token: ref("token") } };
      } else if (intent === "swap_tokens") {
        plan = { type: "proposal", action: "swap", args: { from_token: ref("from_token"), to_token: ref("to_token"), amount: ref("amount") } };
      } else if (intent === "create_schedule") {
        const to = slots.includes("recipient") ? "recipient" : "recipient_name";
        plan = {
          type: "proposal",
          action: "schedule",
          args: { to: ref(to), amount: ref("amount"), token: ref("token"), ...(slots.includes("recurrence") ? { recurrence: ref("recurrence") } : {}), ...(slots.includes("start_time") ? { start_time: ref("start_time") } : {}) },
        };
      } else {
        plan = { type: "final", text: "(offline stand-in model) This is where the real model would answer. Run without --fake-llm to ask NEAR AI." };
      }
      return { ok: true, content: JSON.stringify(plan), model: "offline-stand-in", latencyMs: 0 };
    },
  };
}

/** Records the first request and sends nothing (the `inspect` command). */
export function captureTransport(): LlmTransport & { captured: LlmRequest | null } {
  const t = {
    captured: null as LlmRequest | null,
    async complete(req: LlmRequest): Promise<LlmResponse> {
      t.captured ??= req;
      return { ok: false, error: { kind: "bad_request", retryable: false, message: "inspect: not sent" }, latencyMs: 0 };
    },
  };
  return t;
}
