/**
 * Turns one agent turn into what the chat shows. A turn is the pipeline's reply (`HarnessResponse`,
 * backend/src/schemas/harness.ts) plus what the app agent adds around it (`AppTurn`,
 * backend/src/pipeline/harness/app.ts): fixed notes, a contact added from chat, values taken from
 * earlier in this chat, an address-book collision and the always-full-address setting.
 *
 * Only code-built fields are used: the reply text, the review card, the audit's step, rule and stage
 * names, and the app agent's fixed lines. Nothing here is rendered as HTML.
 */
import type { AppTurn, Collision, HarnessResponse, MemoryValue, RecipientOrigin } from "@paws/core/pipeline/harness/app";
import type { CardMarks, ReviewCardData } from "@/features/approval";
import type { AgentContext } from "./api";
import type { Issue, MittensContent } from "./types";

type Audit = HarnessResponse["audit"];

/**
 * A "blocked" reply is a security stop when a security stage made it: Prompt Guard, the plan or
 * output checks, the alignment judge, or a refused request (intent.*). Prechecks ("Choose an account
 * first"), the transfer policy and model errors are ordinary stops.
 */
const SECURITY_STEPS: ReadonlySet<string> = new Set(["2_prompt_guard", "6b_plan_check", "6c_output_check", "7_alignment"]);
const isSecurityStop = (a: Audit) => SECURITY_STEPS.has(a.step) || a.rule.startsWith("security.") || a.rule.startsWith("intent.");

/**
 * A message held as a possible recovery phrase (backend LIKELY_PHRASE_RULE; the main thread never
 * bundles the pipeline, so the rule is repeated here and a test checks they match).
 */
export const LIKELY_PHRASE_RULE = "security.likely_mnemonic";

/** A missing or rejected API key, or used-up credits: trying again won't help. */
const NOT_RETRYABLE: ReadonlySet<string> = new Set(["llm.auth", "llm.quota"]);

/** Short names for stages that couldn't run. `skippedChecks` has the long developer text (with file paths). */
const STAGE_NAMES: Record<string, string> = {
  prompt_guard_input: "Prompt Guard (your message)",
  prompt_guard_tool_output: "Prompt Guard (tool results)",
  prompt_guard_context: "Prompt Guard (context)",
  alignment_check: "Alignment check",
};
const unchecked = (a: Audit) => a.stages.filter((s) => s.failedOpen).map((s) => STAGE_NAMES[s.stage] ?? s.stage);

/** "send crypto" → "Send crypto" for the choice buttons. The label is also what gets sent back. */
const capitalise = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** Each warning once, by its text. */
const unique = (issues: Issue[]) => issues.filter((w, i) => issues.findIndex((x) => x.message === w.message) === i);

/** PLACEHOLDER(contact-confirm): the line for a recipient added from chat and not confirmed yet. */
export function originLine(origin: RecipientOrigin): string {
  if (origin.addedAt === null) return `${origin.name}: added from chat, not confirmed`;
  const date = new Date(origin.addedAt).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
  return `${origin.name}: added from chat on ${date}, not confirmed`;
}

/** The strong warning when this chat and the address book disagree. Both addresses in full. */
export function collisionLines(c: Collision): string[] {
  return [`Check the address. ${c.name} has two different addresses:`, `From this chat: ${c.sessionAddress}`, `In your address book: ${c.bookAddress}`];
}

/** Which of the card's values came from earlier in this chat. */
function memoryMarks(review: ReviewCardData, fromMemory: readonly MemoryValue[]): { recipient: MemoryValue | null; token: boolean } {
  const r = review.recipient;
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const recipient = r ? (fromMemory.find((m) => m.kind !== "token" && (same(m.value, r.address) || (r.name !== null && same(m.value, r.name)))) ?? null) : null;
  const token = fromMemory.some((m) => m.kind === "token" && same(m.value, review.token));
  return { recipient, token };
}

/** The card's marks: a contact added from chat, values from earlier in this chat, a collision, full addresses. */
export function cardMarks(turn: AppTurn, review: ReviewCardData): CardMarks {
  const origin = turn.recipientOrigin ?? null;
  const fromChat = Boolean(origin && review.recipient && origin.address.toLowerCase() === review.recipient.address.toLowerCase());
  const memory = memoryMarks(review, turn.fromMemory ?? []);
  return {
    fullAddress: turn.fullAddress === true || fromChat || memory.recipient !== null || Boolean(turn.collision),
    recipientFromMemory: memory.recipient !== null,
    memoryName: memory.recipient?.person ?? null,
    tokenFromMemory: memory.token,
    origin: fromChat && origin ? originLine(origin) : null,
    collision: turn.collision ? collisionLines(turn.collision) : [],
  };
}

/**
 * PLACEHOLDER(schedule-form): the pipeline's fixed schedule line (responses.scheduleForm in
 * backend/src/pipeline/harness/responses.ts) says to use the Scheduled payments screen. The chat now
 * shows the form in the reply itself, so that sentence is replaced; anything around it (e.g. "You
 * asked for 2 things…") stays.
 */
export const PIPELINE_SCHEDULE_LINE = "Scheduling from chat isn't available yet; use the Scheduled payments screen. I've filled in what you asked for.";
export const SCHEDULE_IN_CHAT = "Here's the schedule. Fill in anything missing, then review it and confirm with your PIN.";

/**
 * `ctx` is the wallet and account the message was sent for: a draft is signed with that wallet,
 * and a schedule pays from that account, not whatever is selected later.
 */
export function fromAgent(turn: AppTurn, ctx: AgentContext | null): MittensContent {
  const wallet = ctx?.wallet ?? null;
  const r = turn.response;
  const extras = { warnings: r.warnings, unchecked: unchecked(r.audit), demo: false, notes: turn.notes };
  switch (r.kind) {
    case "answer":
      return { ...extras, kind: "answer", text: r.text, ...(r.reminder ? { reminder: r.reminder } : {}) };
    case "clarify":
      return {
        ...extras,
        kind: "clarify",
        text: r.text,
        options: r.options.map((o) => capitalise(o.prompt)),
      };
    case "blocked":
      return { ...extras, kind: "blocked", text: r.text, security: isSecurityStop(r.audit), ...(r.audit.rule === LIKELY_PHRASE_RULE ? { confirmable: true } : {}) };
    case "error":
      return { ...extras, kind: "error", text: r.text, retryable: r.code === "llm_unreachable" && !NOT_RETRYABLE.has(r.audit.rule) };
    // An attached invoice: the chat adds Rust's display card from the pick (store.ts); the text says what was read.
    case "document":
      return { ...extras, kind: "document", text: r.text, docId: r.docId, card: null };
    case "payment_link":
      return {
        ...extras,
        kind: "payment_link",
        text: r.text,
        request: r.request,
        owner: wallet ? { walletId: wallet, from: r.request.recipient } : null,
      };
    case "gift":
      if (r.request.op === "create") {
        return {
          ...extras,
          kind: "gift_form",
          text: r.text,
          request: { amount: r.request.amount, protect: r.request.protect ?? false },
          owner: ctx ? { walletId: ctx.wallet, from: ctx.from } : null,
        };
      }
      return { ...extras, kind: "answer", text: `${r.text}\n\nUse the Gift button for gifts in the app.` };
    case "token":
      // The app's agent reads token requests before the turn (app.ts, with cards); only the terminal turns this reply on.
      return { ...extras, kind: "answer", text: `${r.text}\n\nManage followed tokens in Settings or Notifications in the app.` };
    case "draft": {
      // The turn's soft warnings (e.g. a safety setting) go on the card with its own, each once.
      const review = { ...r.review, warnings: unique([...r.review.warnings, ...r.warnings]) };
      return {
        ...extras,
        kind: "draft",
        text: r.text,
        review,
        status: "ready",
        marks: cardMarks(turn, review),
        // The agent only prepares a draft for a selected wallet; without one there is nothing to sign.
        signable: wallet
          ? { draft: r.draft, wallet, ...(r.documentRef ? { document: { sessionId: r.sessionId, ...r.documentRef } } : {}) }
          : null,
      };
    }
    case "batch_draft": {
      return {
        ...extras,
        kind: "batch_draft",
        text: r.text,
        mode: r.mode,
        items: r.items.map((item) => {
          const review = { ...item.review, warnings: unique([...item.review.warnings, ...r.warnings]) };
          return {
            index: item.index,
            op: item.op,
            label: item.label,
            review,
            status: "ready" as const,
            marks: cardMarks(turn, review),
            signable: wallet ? { draft: item.draft, wallet } : null,
          };
        }),
        ...(r.schedules?.length
          ? {
              schedules: r.schedules.map((s) => ({
                index: s.index,
                label: s.label,
                prefill: {
                  recipient: s.prefill.recipient?.address ?? null,
                  amount: s.prefill.amount,
                  token: s.prefill.token,
                  recurrence: s.prefill.recurrence,
                  startLocal: s.prefill.startLocal,
                  ...(s.prefill.maxPayments !== undefined ? { maxPayments: s.prefill.maxPayments } : {}),
                  ...(s.prefill.label ? { label: s.prefill.label } : {}),
                },
                owner: ctx ? { walletId: ctx.wallet, from: ctx.from } : null,
              })),
            }
          : {}),
        ...(r.totalGasEth ? { totalGasEth: r.totalGasEth } : {}),
        ...(r.projectedSummary ? { projectedSummary: r.projectedSummary } : {}),
      };
    }
    case "schedule_form": {
      const p = r.prefill;
      return {
        ...extras,
        kind: "schedule_form",
        text: r.text.includes(PIPELINE_SCHEDULE_LINE) ? r.text.replace(PIPELINE_SCHEDULE_LINE, SCHEDULE_IN_CHAT) : r.text,
        prefill: {
          recipient: p.recipient?.address ?? null,
          amount: p.amount,
          token: p.token,
          recurrence: p.recurrence,
          startLocal: p.startLocal,
          ...(p.maxPayments !== undefined ? { maxPayments: p.maxPayments } : {}),
          ...(p.label ? { label: p.label } : {}),
        },
        owner: ctx ? { walletId: ctx.wallet, from: ctx.from } : null,
        ...(r.documentRef ? { document: { sessionId: r.sessionId, ...r.documentRef } } : {}),
      };
    }
    case "schedule_action": {
      return {
        ...extras,
        kind: "schedule_action",
        text: r.text,
        action: r.action,
        ...(r.schedule ? { schedule: r.schedule } : {}),
        ...(r.candidates ? { candidates: r.candidates } : {}),
      };
    }
    case "tx_form": {
      const p = r.prefill;
      return {
        ...extras,
        kind: "tx_form",
        text: r.text,
        prefill: {
          op: p.op,
          recipient: p.recipient ?? null,
          amount: p.amount,
          token: p.token ?? null,
          fromToken: p.fromToken ?? null,
          toToken: p.toToken ?? null,
          slippageBps: p.slippageBps ?? null,
        },
        missing: r.missing,
        // The account the request named (the Agent Account), never silently the selected one.
        owner: ctx ? (r.from ? { walletId: ctx.wallet, from: r.from.address, name: r.from.name } : { walletId: ctx.wallet, from: ctx.from }) : null,
      };
    }
    case "pool_deposit": {
      return {
        ...extras,
        kind: "pool_deposit",
        text: r.text,
        prefill: r.prefill,
      };
    }
    case "pool_withdraw": {
      return {
        ...extras,
        kind: "pool_withdraw",
        text: r.text,
        prefill: r.prefill,
      };
    }
  }
}
