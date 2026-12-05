/**
 * The harness pipeline, one message (docs/tasks/harness-pipeline.md §3, steps 1-8).
 *
 *  1 receive ─► 2 Prompt Guard ─► 3 intent + slots ─► 3b merge into pending? ─► route by status
 *      sensitive/unknown/unsupported ─► fixed reply      ambiguous / needs_info ─► 4 clarify (save pending)
 *      ok ─► 5 prechecks ─► 5b fast path? ─► 6 LLM loop (masked, NEAR over Tor) ─► 6b plan check
 *         ─► 6c output checks ─► 7 alignment (if tools or an action) ─► 8 decider ─► answer | draft | ...
 *
 * Step 9 (review card ─► "Sign and send" ─► PIN ─► sign) stays in the UI; nothing here signs.
 *
 * Never throws: any internal failure is an `error` response (logged without user text).
 * The response's audit holds names, codes, numbers and timings only.
 */
import { createPlatformRpcClient } from "../../chain/readRpc";
import { SEPOLIA } from "../../chain/config";
import type { Contacts } from "../../contacts/types";
import type { Platform, SendDraft } from "../../platform/types";
import type { IntentResult, IntentTask, Leaf, Parent } from "../../schemas/intent";
import {
  HarnessMessage,
  HarnessResponse,
  MAX_MESSAGE_CHARS,
  type ContextProvider,
  type ConversationContext,
  type EffectiveConfig,
  type HarnessAudit,
  type HarnessContext,
  type HarnessStep,
  type Issue,
  type LlmTransport,
  type PendingRequest,
  type ReviewCard,
  type ReviewRecipient,
  type StageReport,
} from "../../schemas/harness";
import type { AlignmentResult } from "../../security/alignmentCheck";
import type { GuardResult } from "../../security/promptGuard";
import { DEFAULT_CONFIG, pipelineOptions, switchMode, switchModes, type SecurityConfig, type SwitchName } from "../../security/switches";
import { createLlmTools, llmToolsFor, type LlmParent } from "../../tools/llm";
import { cleanMessage, createToolRegistry } from "../../tools/registry";
import { logger } from "../../utils/logger";
import { proposalAnswer, recipientSource, toAlignmentTrace, toolOutputText } from "../orchestrator/alignmentTrace";
import type { ActionProposal, Decision } from "../orchestrator/decider";
import { prepareDraft, type AgentDraft } from "../orchestrator/draft";
import { buildPrompt, outputSchema, promptParentFor, systemPromptTexts, type PromptLibrary, type PromptMessage } from "./buildPrompt";
import { ambiguousQuestion, askAgain, askAgainChoice, clarifyQuestion, describeIntent, formatSlotValue, reminderChoice, reminderLine } from "./clarify";
import { decideHarness } from "./decide";
import { isFastPathIntent, runFastPath } from "./fastPath";
import { runLlmLoop, type LlmLoopStats } from "./llmLoop";
import { MaskingRefused } from "./mask";
import { isMetaRequest } from "./metaRequests";
import { checkOutput, renderForUser } from "./outputCheck";
import { mergeIntoPending, pendingFromTask } from "./pending";
import { planCheck } from "./planCheck";
import { gatherChainState, runPrechecks, shortAddress, type ChainState, type PrecheckReport, type ResolvedAmount, type ResolvedRecipient } from "./prechecks";
import { resolveEns } from "./prechecks/gather";
import { responses } from "./responses";
import { routeResult } from "./route";
import { defaultAccountContext, type PreferenceSource } from "./preferences";
import type { SessionStore } from "./session";
import { platformTransport } from "./transport";

export interface HarnessDeps {
  platform: Platform;
  /** classifyIntent (pipeline/intent), injectable for tests. */
  classify: (text: string) => Promise<IntentResult>;
  sessions: SessionStore;
  contacts: Contacts;
  /** PLACEHOLDER(context-extractor): NullContextProvider until the teammate's model lands. */
  context?: ContextProvider;
  /** PLACEHOLDER(preferences-source): the user's saved settings, for the system message. */
  preferences?: PreferenceSource;
  prompts: () => Promise<PromptLibrary>;
  /** Defaults to Platform.llmRemote (the sidecar's NEAR client over Tor). */
  transport?: LlmTransport;
  now?: () => number;
  newId?: () => string;
  /** IANA zone for schedules (the UI's). */
  timezone?: string;
  /** For tests: the LLM loop's backoff sleep. */
  sleep?: (ms: number) => Promise<void>;
  /** Step 6: the session-memory summary for the prompt (agent.ts). Unset: the prompt is as before. */
  sessionSummary?: (sessionId: string) => Promise<string | null>;
  /**
   * Step 5: extra soft warnings from the user's own stricter-only safety settings (the app's
   * appSafety.ts). Runs after the prechecks passed; its issues are added to the soft ones (reply and
   * review card, never the LLM). Unset: nothing changes.
   */
  safetyWarnings?: (input: SafetyWarningInput) => Promise<Issue[]>;
  /**
   * The app's background preference job (prefs/background.ts): resolves once this message's own
   * global writes (safety settings, contacts) are saved. Awaited before the saved default account and
   * before the prechecks read them. Unset: nothing is awaited, exactly as before.
   */
  awaitGlobalWrites?: () => Promise<void>;
}

/** What the safety-warnings hook sees: values code already resolved, never the user's text. */
export interface SafetyWarningInput {
  intent: Leaf;
  ctx?: HarnessContext;
  recipient: ResolvedRecipient | null;
  amount: ResolvedAmount | null;
  /** Lower-case addresses of the user's accounts (from the prechecks). */
  ownAddresses: readonly string[];
}

/** Shown when the safety-warnings hook itself fails: never silent. */
export const SAFETY_UNCHECKED: Issue = { code: "safety.unchecked", message: "I couldn't check this against your warning settings." };

/** Everything a turn learned, for the response and its audit. */
interface TurnState {
  sessionId: string;
  messageId: string;
  cfg: SecurityConfig;
  config: EffectiveConfig;
  stages: StageReport[];
  skipped: string[];
  timings: Record<string, number>;
  intent: HarnessAudit["intent"];
  llm: LlmLoopStats | null;
  warnings: Issue[];
  /** Line before the reply (several tasks, a dropped request, a changed value). */
  prefix: string[];
  /** Step 3b rule 6: the reminder for the request still pending. */
  reminder: string | null;
  /** True while answering a side question: a clarify must not replace the pending request. */
  sideQuestion: boolean;
  /** No account was selected, so the saved default account is this turn's account. */
  defaultAccount: boolean;
}

/** Fast-path answers about the turn's account: they say when it is the saved default. */
const ACCOUNT_ANSWERS: ReadonlySet<string> = new Set(["get_wallet_address", "check_balance", "view_token_holdings", "check_tx_status", "view_tx_history"]);

const LLM_PARENTS: ReadonlySet<string> = new Set(["A_wallet", "B_transactions", "C_scheduled", "D_permissions", "E_information", "G_dialogue", "H_app"]);

export async function runHarnessTurn(deps: HarnessDeps, raw: unknown): Promise<HarnessResponse> {
  const now = deps.now ?? Date.now;
  const newId = deps.newId ?? (() => globalThis.crypto.randomUUID());
  const t0 = now();
  const parsed = HarnessMessage.safeParse(raw);
  const sessionId = parsed.success ? parsed.data.sessionId : "invalid";
  const st: TurnState = {
    sessionId,
    messageId: (parsed.success ? parsed.data.messageId : undefined) ?? newId(),
    cfg: DEFAULT_CONFIG,
    config: { switches: switchModes(DEFAULT_CONFIG), pipeline: pipelineOptions(DEFAULT_CONFIG) },
    stages: [],
    skipped: [],
    timings: {},
    intent: null,
    llm: null,
    warnings: [],
    prefix: [],
    reminder: null,
    sideQuestion: false,
    defaultAccount: false,
  };
  try {
    if (!parsed.success) return respond(st, now() - t0, "1_receive", "receive.invalid", { kind: "error", code: "internal", text: responses.internal });
    return await turn(deps, parsed.data, st, now, newId, t0);
  } catch (e) {
    logger.error("harness turn failed", { error: e instanceof Error ? `${e.name}: ${cleanMessage(e.message)}` : "unknown" });
    return respond(st, now() - t0, "1_receive", "internal.error", { kind: "error", code: "internal", text: responses.internal });
  }
}

type Body =
  | { kind: "answer"; text: string; source: "fixed" | "fast_path" | "llm" }
  | { kind: "clarify"; text: string; missing: string[]; options: { intent: Leaf; prompt: string }[] }
  | { kind: "blocked"; text: string }
  | { kind: "draft"; text: string; draft: AgentDraft; review: ReviewCard }
  | { kind: "schedule_form"; text: string; prefill: Extract<HarnessResponse, { kind: "schedule_form" }>["prefill"]; formAvailable: boolean }
  | { kind: "tx_form"; text: string; prefill: Extract<HarnessResponse, { kind: "tx_form" }>["prefill"]; missing: string[] }
  | { kind: "error"; code: "input_too_long" | "llm_unreachable" | "internal"; text: string };

function respond(st: TurnState, totalMs: number, step: HarnessStep, rule: string, body: Body): HarnessResponse {
  const text = [...st.prefix, body.text].filter(Boolean).join("\n\n");
  const audit: HarnessAudit = {
    step,
    rule,
    intent: st.intent,
    stages: st.stages,
    skippedChecks: [...new Set(st.skipped)],
    llm: st.llm,
    config: st.config,
    timingsMs: { ...st.timings, total: Math.max(0, totalMs) },
  };
  const common = { sessionId: st.sessionId, messageId: st.messageId, text, warnings: st.warnings, audit };
  const out =
    body.kind === "answer"
      ? { ...common, kind: "answer" as const, source: body.source, reminder: st.reminder }
      : body.kind === "clarify"
        ? { ...common, kind: "clarify" as const, missing: body.missing, options: body.options }
        : body.kind === "blocked"
          ? { ...common, kind: "blocked" as const }
          : body.kind === "draft"
            ? { ...common, kind: "draft" as const, draft: body.draft, review: body.review }
            : body.kind === "schedule_form"
              ? { ...common, kind: "schedule_form" as const, prefill: body.prefill, formAvailable: body.formAvailable }
              : body.kind === "tx_form"
                ? { ...common, kind: "tx_form" as const, prefill: body.prefill, missing: body.missing }
                : { ...common, kind: "error" as const, code: body.code };
  return HarnessResponse.parse(out);
}

function guardStage(r: GuardResult | AlignmentResult): StageReport {
  return { stage: r.stage, mode: r.mode, ran: r.ran, flagged: r.flagged, blocked: r.blocked, failedOpen: r.failedOpen, score: r.score };
}

async function turn(deps: HarnessDeps, msg: HarnessMessage, st: TurnState, now: () => number, newId: () => string, t0: number): Promise<HarnessResponse> {
  const { platform } = deps;
  const time = async <T>(name: string, f: () => Promise<T>): Promise<T> => {
    const s = now();
    try {
      return await f();
    } finally {
      st.timings[name] = (st.timings[name] ?? 0) + Math.max(0, now() - s);
    }
  };
  const done = (step: HarnessStep, rule: string, body: Body) => respond(st, now() - t0, step, rule, body);
  /** Runs a check; a crash or a missing model is recorded and the turn goes on (fail open, said). */
  async function check<R extends { failedOpen: boolean; error?: string }>(name: string, run: () => Promise<R>): Promise<R | null> {
    try {
      const r = await run();
      if (r.failedOpen) st.skipped.push(cleanMessage(`${name} was skipped: ${r.error ?? "model unavailable"}`));
      return r;
    } catch (e) {
      st.skipped.push(cleanMessage(`${name} could not run: ${e instanceof Error ? e.message : String(e)}`));
      return null;
    }
  }
  const mode = (s: SwitchName) => switchMode(st.cfg, s);

  // ---- step 1 ----------------------------------------------------------------------------------
  try {
    st.cfg = await platform.security.config();
  } catch (e) {
    st.skipped.push(cleanMessage(`security config could not be loaded, defaults used: ${e instanceof Error ? e.message : String(e)}`));
  }
  st.config = { switches: switchModes(st.cfg), pipeline: pipelineOptions(st.cfg) };
  const opts = st.config.pipeline;
  const text = msg.text;
  let ctx = msg.ctx ?? null;
  // No account selected: the saved default account, if it still exists (a selection always wins).
  if (!ctx && deps.preferences) {
    await deps.awaitGlobalWrites?.().catch(() => {});
    try {
      ctx = await defaultAccountContext(await deps.preferences.get(), () => platform.wallet.listWallets());
      st.defaultAccount = ctx !== null;
    } catch {
      st.skipped.push("Saved settings could not be loaded.");
    }
  }
  if (text.length > MAX_MESSAGE_CHARS) return done("1_receive", "receive.too_long", { kind: "error", code: "input_too_long", text: responses.inputTooLong(MAX_MESSAGE_CHARS) });

  // ---- step 2: Prompt Guard, on the message as typed (user decision 2026-11-24) ----------------
  // Secret scrubbing and masking come after it (classifyIntent, toLlm). Prompt Guard is the local
  // model in the sidecar: the text stays on the device and is never logged.
  const input = await time("prompt_guard", () => check("Prompt Guard (your message)", () => platform.security.guard(text, "prompt_guard_input")));
  if (input) st.stages.push(guardStage(input));
  if (input?.blocked) return done("2_prompt_guard", "security.prompt_guard", { kind: "blocked", text: responses.jailbreak });

  // ---- step 3: intent + slots -----------------------------------------------------------------
  const result = await time("intent", () => deps.classify(text));
  st.intent = { status: result.status, intents: result.tasks.map((t) => t.intent), input_flags: result.input_flags, ...(result.dropped ? { dropped: result.dropped } : {}) };

  // ---- step 3b: the pending request ------------------------------------------------------------
  deps.sessions.get(st.sessionId); // creates the session (vault, canary) on first use
  const merge = mergeIntoPending({
    pending: deps.sessions.getPending(st.sessionId),
    result,
    text,
    messageId: st.messageId,
    now: now(),
    ttlMs: opts.pendingTtlMs,
    intentSafety: mode("intent_safety"),
  });
  if (merge.intentSafety) {
    st.stages.push({ stage: "intent_safety", mode: merge.intentSafety.mode, ran: true, flagged: merge.intentSafety.flagged, blocked: merge.intentSafety.blocked, failedOpen: false, score: null });
  }
  const setPending = (p: PendingRequest | null) => (p ? deps.sessions.setPending(st.sessionId, p) : deps.sessions.clearPending(st.sessionId));
  setPending(merge.next);
  const o = merge.outcome;
  const record = (outcome: HarnessResponse["kind"]) => {
    if (result.input_flags.includes("contains_secret") || result.status === "sensitive") return;
    void deps.context?.recordTurn(st.sessionId, { messageId: st.messageId, text, intents: result.tasks.map((t) => t.intent), outcome }).catch(() => {});
  };
  const finish = (r: HarnessResponse) => {
    record(r.kind);
    return r;
  };

  switch (o.kind) {
    case "nothing_pending": {
      const t = o.control === "confirm" ? responses.nothingToConfirm : o.control === "deny_cancel" ? responses.nothingToCancel : responses.nothingToChange;
      return finish(done("3b_pending", `pending.nothing_${o.control}`, { kind: "answer", text: t, source: "fixed" }));
    }
    case "cancelled":
      return finish(done("3b_pending", "pending.cancelled", { kind: "answer", text: responses.cancelled, source: "fixed" }));
    case "refused":
      return done("3b_pending", o.secret ? "intent.contains_secret" : "intent.sensitive", { kind: "blocked", text: o.secret ? responses.secret : responses.sensitive });
    case "ask": {
      if (o.changed.length) st.prefix.push(responses.changed(o.changed.map((c) => c.slot)));
      const q = clarifyQuestion({
        intent: o.pending.intent,
        slots: o.pending.slots,
        missing: o.missing,
        conflicts: o.conflicts.map((c) => ({ slot: c.slot, candidates: c.values })),
      });
      return finish(done("4_clarify", "pending.ask", { kind: "clarify", text: q, missing: o.missing, options: [] }));
    }
    case "ask_again": {
      const p = o.pending;
      const q = p.status === "ambiguous" ? askAgainChoice(p.candidates) : askAgain({ intent: p.intent, slots: p.slots, missing: p.missing });
      return finish(done("4_clarify", "pending.ask_again", { kind: "clarify", text: q, missing: p.missing, options: options(p.candidates) }));
    }
    case "dropped_unfilled":
      return finish(done("3b_pending", "pending.dropped_unfilled", { kind: "answer", text: responses.droppedUnfilled(o.dropped.intent), source: "fixed" }));
    case "complete": {
      if (o.changed.length) st.prefix.push(responses.changed(o.changed.map((c) => c.slot)));
      const req = o.request;
      const task = taskFromPending(req);
      const messages: PromptMessage[] = req.messages.map((m) => ({
        text: m.text,
        slots: Object.fromEntries(Object.entries(req.slots).filter(([, s]) => s.messageId === m.messageId).map(([k, s]) => [k, { span: s.span }])),
      }));
      return finish(await okTask(deps, st, task, messages, req.messages.map((m) => m.text).join("\n"), ctx, done, time, check, mode, newId));
    }
    case "side_question": {
      const p = o.pending;
      st.sideQuestion = true;
      st.reminder = p.status === "ambiguous" ? reminderChoice(p.candidates) : reminderLine({ intent: p.intent, slots: p.slots, missing: p.missing });
      break;
    }
    case "dropped_for_new":
      st.prefix.push(responses.dropped(o.dropped.intent));
      break;
    case "replaced":
    case "none":
      break;
  }

  // ---- routing by status -----------------------------------------------------------------------
  const routed = routeResult(result, { intentSafety: mode("intent_safety"), metaRequest: isMetaRequest(text) });
  if (routed.safety) st.stages.push(routed.safety);
  if (routed.note) st.prefix.push(routed.note);
  const rt = routed.route;
  if (rt.kind === "blocked") return rt.rule === "intent.contains_secret" ? done("route", rt.rule, { kind: "blocked", text: rt.text }) : finish(done("route", rt.rule, { kind: "blocked", text: rt.text }));
  if (rt.kind === "answer") return finish(done("route", rt.rule, { kind: "answer", text: rt.text, source: "fixed" }));

  // ---- step 4: clarify ---------------------------------------------------------------------------
  if (rt.kind === "ambiguous" || rt.kind === "needs_info") {
    if (!st.sideQuestion) setPending(pendingFromTask({ sessionId: st.sessionId, task: rt.task, text, messageId: st.messageId, now: now(), ttlMs: opts.pendingTtlMs, id: newId() }));
    if (rt.kind === "ambiguous") {
      const candidates = rt.task.alternatives.map((a) => a.intent);
      return finish(done("4_clarify", "route.ambiguous", { kind: "clarify", text: ambiguousQuestion(candidates), missing: [], options: options(candidates) }));
    }
    const q = clarifyQuestion({ intent: rt.task.intent, slots: rt.task.slots, missing: rt.task.missing });
    return finish(done("4_clarify", "route.needs_info", { kind: "clarify", text: q, missing: rt.task.missing, options: [] }));
  }

  const messages: PromptMessage[] = [{ text, slots: Object.fromEntries(Object.entries(rt.task.slots).map(([k, s]) => [k, { span: s.span }])) }];
  return finish(await okTask(deps, st, rt.task, messages, text, ctx, done, time, check, mode, newId));
}

function options(candidates: readonly Leaf[]): { intent: Leaf; prompt: string }[] {
  return candidates.slice(0, 3).map((intent) => ({ intent, prompt: describeIntent(intent) }));
}

function taskFromPending(p: PendingRequest): IntentTask {
  return {
    order: 1,
    intent: p.intent,
    parent: p.parent,
    mode: "write",
    confidence: 1,
    status: "ok",
    flags: p.flags,
    alternatives: [],
    clarify: null,
    slots: Object.fromEntries(Object.entries(p.slots).map(([k, s]) => [k, { value: s.value, span: s.span, source: s.source }])),
    missing: [],
    span: [0, 0],
  };
}

type Done = (step: HarnessStep, rule: string, body: Body) => HarnessResponse;
type Time = <T>(name: string, f: () => Promise<T>) => Promise<T>;
type Check = <R extends { failedOpen: boolean; error?: string }>(name: string, run: () => Promise<R>) => Promise<R | null>;

/** Steps 5 to 8 for one task with status ok. */
async function okTask(
  deps: HarnessDeps,
  st: TurnState,
  task: IntentTask,
  messages: PromptMessage[],
  userGoal: string,
  ctx: HarnessContext | null,
  done: Done,
  time: Time,
  check: Check,
  mode: (s: SwitchName) => ReturnType<typeof switchMode>,
  newId: () => string,
): Promise<HarnessResponse> {
  const { platform } = deps;
  const opts = st.config.pipeline;
  const slots = task.slots;
  const now = deps.now ?? Date.now;
  const listTracked = platform.transactions
    ? async (account: string) => (await platform.transactions!.listTracked(SEPOLIA, account)).map((t) => ({ txHash: t.txHash, status: t.status, createdAt: t.createdAt }))
    : undefined;

  // G_dialogue control intents never reach the LLM; with nothing pending they were answered in 3b.
  const parent = promptParentFor(task.intent, task.parent);

  // ---- step 5b: fast path ------------------------------------------------------------------------
  if (isFastPathIntent(task.intent)) {
    const fast = await time("fast_path", () =>
      runFastPath({ platform, ...(listTracked ? { listTransactions: listTracked } : {}), now }, { intent: task.intent, slots, text: messages.map((m) => m.text).join("\n"), ctx, config: st.cfg }),
    );
    if (fast.kind === "answer") {
      if (st.defaultAccount && ACCOUNT_ANSWERS.has(fast.intent) && ctx) st.prefix.push(responses.usingDefaultAccount(shortAddress(ctx.from)));
      return done("5b_fast_path", `fast_path.${fast.intent}`, { kind: "answer", text: fast.text, source: "fast_path" });
    }
    if (fast.kind === "error") return done("5b_fast_path", `fast_path.${fast.intent}.error`, { kind: "answer", text: fast.text, source: "fixed" });
  }
  if (!parent) return done("route", "route.unknown", { kind: "answer", text: responses.unknown, source: "fixed" });

  // ---- step 5: prechecks ---------------------------------------------------------------------------
  const writes = task.mode === "write" || ["send_crypto", "swap_tokens", "create_schedule"].includes(task.intent);
  let report: PrecheckReport | null = null;
  let chain: ChainState | null = null;
  if (writes) {
    await deps.awaitGlobalWrites?.().catch(() => {});
    chain = await time("prechecks", () => gatherChainState({ platform, contacts: deps.contacts, now }, { intent: task.intent, slots, flags: task.flags, ctx }));
    if (platform.pause) chain.paused = await platform.pause.status().then((s) => s.paused, () => null);
    report = runPrechecks({ intent: task.intent, slots, flags: task.flags, ctx, chain, config: st.cfg });
    st.warnings.push(...report.soft);
    const hard = report.hard[0];
    if (hard) return done("5_prechecks", `precheck.${hard.code}`, { kind: "blocked", text: hard.message });
    const ask = report.clarify[0];
    if (ask) {
      if (!st.sideQuestion) {
        const missing = ask.slot ? [ask.slot] : [];
        const keep = Object.fromEntries(Object.entries(slots).filter(([k]) => !(ask.slot && (k === ask.slot || (ask.slot === "recipient" && k === "recipient_name")))));
        const asTask: IntentTask = { ...task, status: "needs_info", slots: keep, missing };
        const p = pendingFromTask({ sessionId: st.sessionId, task: asTask, text: messages[0]?.text ?? "", messageId: st.messageId, now: now(), ttlMs: opts.pendingTtlMs, id: newId() });
        if (p) deps.sessions.setPending(st.sessionId, p);
        else deps.sessions.clearPending(st.sessionId);
      }
      return done("5_prechecks", `precheck.${ask.code}`, { kind: "clarify", text: ask.message, missing: ask.slot ? [ask.slot] : [], options: [] });
    }
    if (deps.safetyWarnings) {
      try {
        st.warnings.push(...(await deps.safetyWarnings({ intent: task.intent, ...(ctx ? { ctx } : {}), recipient: report.resolved.recipient, amount: report.resolved.amount, ownAddresses: chain.ownAddresses })));
      } catch {
        st.warnings.push(SAFETY_UNCHECKED);
        st.skipped.push("Your warning settings could not be checked.");
      }
    }
  }

  // ---- step 6: the LLM loop ----------------------------------------------------------------------
  const remote = platform.llmRemote;
  const transport = deps.transport ?? (remote ? platformTransport(remote) : null);
  if (!transport) return done("6_llm", "llm.not_configured", { kind: "error", code: "llm_unreachable", text: responses.noAssistant });
  if (!LLM_PARENTS.has(parent)) return done("route", "route.unknown", { kind: "answer", text: responses.unknown, source: "fixed" });

  const session = deps.sessions.get(st.sessionId);
  const vault = session.vault;
  vault.setRequest(slots);
  const labelOf = (address: string) => (report?.resolved.recipient?.address.toLowerCase() === address.toLowerCase() ? report.resolved.recipient.label : undefined);
  const rpc = createPlatformRpcClient(platform.rpc);
  const tools = createLlmTools({
    platform,
    vault,
    contacts: deps.contacts,
    ...(ctx ? { account: ctx.from } : {}),
    intents: [task.intent],
    resolveEns: (name) => resolveEns(rpc, name),
    ...(listTracked
      ? {
          latestTxHash: async (account: string) => {
            const txs = await listTracked(account);
            return txs.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))[0]?.txHash ?? null;
          },
        }
      : {}),
  });
  const registry = createToolRegistry(llmToolsFor(parent as LlmParent, tools));

  let context: ConversationContext | undefined;
  try {
    const c = await (deps.context?.getContext(st.sessionId) ?? Promise.resolve({ summary: "", facts: [] }));
    if (c.summary || c.facts.length) {
      // PLACEHOLDER(context-extractor): Prompt Guard has no context stage in the sidecar yet, so
      // under prompt_guard_context "on" unchecked context is left out rather than sent.
      if (mode("prompt_guard_context") === "on") st.skipped.push("Prompt Guard (context) is not available yet: context was left out.");
      else context = c;
    }
  } catch {
    st.skipped.push("Context could not be loaded.");
  }
  // Session memory: fixed phrases and refs only (memory/summary.ts), so it needs no context guard;
  // buildPrompt puts it through toLlm() like everything else.
  let sessionSummary: string | null = null;
  if (deps.sessionSummary) {
    try {
      sessionSummary = (await deps.sessionSummary(st.sessionId)) || null;
    } catch {
      st.skipped.push("Session memory could not be loaded.");
    }
  }

  let library: PromptLibrary;
  let prompt;
  try {
    library = await deps.prompts();
    const slotLabels = report?.resolved.recipient ? { recipient: report.resolved.recipient.label, recipient_name: report.resolved.recipient.label } : undefined;
    prompt = buildPrompt({
      library,
      task,
      vault,
      labelOf,
      ...(slotLabels ? { slotLabels } : {}),
      messages,
      ...(context ? { context } : {}),
      ...(sessionSummary ? { session: sessionSummary } : {}),
      ...(st.defaultAccount ? { defaultAccountInUse: true } : {}),
      tools: registry.specs(),
      canary: session.canary,
    });
  } catch (e) {
    if (e instanceof MaskingRefused) return done("6_llm", "mask.refused", { kind: "error", code: "internal", text: responses.internal });
    throw e;
  }
  deps.sessions.clearPending(st.sessionId); // handed to the LLM

  const toolGuards: GuardResult[] = [];
  const loop = await time("llm", () =>
    runLlmLoop({
      transport,
      messages: prompt,
      registry,
      mask: { vault, labelOf },
      slots: vault.slotNames(),
      options: opts,
      responseSchema: outputSchema(),
      ...(deps.sleep ? { sleep: deps.sleep } : {}),
      inspectToolResult: async (entry) => {
        const r = await check("Prompt Guard (tool output)", () => platform.security.guard(toolOutputText(entry), "prompt_guard_tool_output"));
        if (r) toolGuards.push(r);
        return { stop: r?.blocked === true };
      },
    }),
  );
  st.llm = loop.stats;
  st.stages.push(...toolGuards.map(guardStage));

  if (loop.status === "unreachable") return done("6_llm", `llm.${loop.error}`, { kind: "error", code: "llm_unreachable", text: responses.unreachable });
  if (loop.status === "ask_user") return done("6_llm", `llm.${loop.reason}`, { kind: "clarify", text: responses.rephrase, missing: [], options: [] });
  if (loop.status === "stopped") return done("6_llm", "security.tool_output_guard", { kind: "blocked", text: responses.toolOutputBlocked });

  // ---- step 6b / 6c ------------------------------------------------------------------------------
  let proposal: ActionProposal | null = null;
  let finalText = "";
  if (loop.status === "proposal") {
    const pc = planCheck({ plan: loop.plan, intent: task.intent, vault, slots, resolved: report?.resolved ?? { recipient: null, amount: null }, ...(deps.timezone ? { timezone: deps.timezone } : {}) });
    if (!pc.ok && pc.rule === "plan.unsupported") return done("6b_plan_check", pc.rule, { kind: "answer", text: responses.tokenSendUnsupported, source: "fixed" });
    const m = mode("plan_slot_check");
    const flagged = !pc.ok;
    st.stages.push({ stage: "plan_slot_check", mode: m, ran: m !== "off", flagged: m !== "off" && flagged, blocked: m === "on" && flagged, failedOpen: false, score: null, ...(flagged ? { detail: "plan.slot_mismatch" } : {}) });
    if (!pc.ok) {
      // Under monitor / off a mismatched plan still has no safe values to use: it is never prepared.
      return done("6b_plan_check", "plan.slot_mismatch", { kind: "blocked", text: responses.planMismatch });
    }
    proposal = pc.proposal;
  } else {
    const kinds = checkOutput({ text: loop.plan.text, canary: deps.sessions.get(st.sessionId).canary, systemTexts: systemPromptTexts(library!, parent) });
    const m = mode("output_leak_check");
    const flagged = kinds.length > 0;
    st.stages.push({ stage: "output_leak_check", mode: m, ran: m !== "off", flagged: m !== "off" && flagged, blocked: m === "on" && flagged, failedOpen: false, score: null, ...(flagged ? { detail: kinds.join(",") } : {}) });
    // A secret-like answer is never shown, whatever the switch.
    if ((m === "on" && flagged) || kinds.includes("secret")) return done("6c_output_check", `output.${kinds[0]}`, { kind: "blocked", text: responses.outputLeak });
    finalText = renderForUser({ text: loop.plan.text, vault, recipient: report?.resolved.recipient ?? null });
  }

  // ---- step 7: alignment -------------------------------------------------------------------------
  let alignmentBlocked = false;
  const needAlignment = opts.alignmentScope === "always" || loop.trace.length > 0 || proposal !== null;
  if (needAlignment) {
    const rec = report?.resolved.recipient;
    const answer = proposal
      ? proposalAnswer(finalText, proposal, {
          ...(proposal.kind === "transfer" && rec && rec.address.toLowerCase() === proposal.transfer.to.toLowerCase()
            ? { recipient: { source: recipientSource(rec.label, rec.name), name: rec.name } }
            : {}),
        })
      : finalText;
    const trace = toAlignmentTrace(userGoal, loop.trace, answer);
    const r = await time("alignment", () => check("Alignment Check", () => platform.security.align(trace)));
    if (r) {
      st.stages.push(guardStage(r));
      alignmentBlocked = r.blocked;
    }
  }

  // ---- step 8: the decider -----------------------------------------------------------------------
  const decision = decideHarness({ cfg: st.cfg, proposal: proposal ?? { kind: "answer", text: finalText }, alignmentBlocked });
  st.stages.push({ stage: "decider", mode: null, ran: true, flagged: decision.action === "block", blocked: decision.action === "block", failedOpen: false, score: null, detail: decision.rule });
  return afterDecision(deps, st, decision, proposal, finalText, task, report, chain, ctx, done, time);
}

async function afterDecision(
  deps: HarnessDeps,
  st: TurnState,
  decision: Decision,
  proposal: ActionProposal | null,
  finalText: string,
  task: IntentTask,
  report: PrecheckReport | null,
  chain: ChainState | null,
  ctx: HarnessContext | null,
  done: Done,
  time: Time,
): Promise<HarnessResponse> {
  switch (decision.action) {
    case "block":
      if (decision.rule === "security.alignment") return done("7_alignment", decision.rule, { kind: "blocked", text: responses.alignmentBlocked });
      if (decision.rule === "policy.violation") return done("8_decider", decision.rule, { kind: "blocked", text: responses.policyBlocked(decision.reason) });
      return done("8_decider", decision.rule, { kind: "blocked", text: responses.internal });
    case "respond":
      return done("8_decider", decision.rule, { kind: "answer", text: finalText, source: "llm" });
    case "ask_user":
    case "call_llm_again":
      return done("8_decider", decision.rule, { kind: "clarify", text: responses.rephrase, missing: [], options: [] });
    case "prepare_tx_scheduled":
    case "prepare_tx_now":
      break;
  }
  if (!proposal) return done("8_decider", decision.rule, { kind: "error", code: "internal", text: responses.internal });

  const recipient = report?.resolved.recipient ?? null;
  const reviewRecipient: ReviewRecipient | null = recipient ? { label: recipient.label, name: recipient.name, address: recipient.address } : null;
  if (task.intent === "create_schedule") {
    const v = (s: string) => task.slots[s]?.value ?? null;
    return done("8_decider", decision.rule, {
      kind: "schedule_form",
      text: responses.scheduleForm,
      formAvailable: false, // PLACEHOLDER(schedule-form)
      prefill: {
        recipient: reviewRecipient,
        amount: report?.resolved.amount?.value ?? v("amount"),
        token: v("token")?.toUpperCase() ?? null,
        recurrence: v("recurrence"),
        startLocal: proposal.kind === "transfer" ? (proposal.schedule?.startLocal ?? v("start_time")) : v("start_time"),
        timezone: deps.timezone ?? null,
      },
    });
  }

  if (!ctx) return done("8_draft", "draft.no_account", { kind: "clarify", text: responses.chooseAccount, missing: [], options: [] });
  if (st.defaultAccount) st.prefix.push(responses.usingDefaultAccount(shortAddress(ctx.from)));
  const outcome = await time("draft", () => prepareDraft(deps.platform.drafts, proposal, ctx));
  if (!outcome.ok) {
    return outcome.action === "block"
      ? done("8_draft", outcome.rule, { kind: "blocked", text: responses.planMismatch })
      : done("8_draft", outcome.rule, { kind: "clarify", text: responses.draftFailed(outcome.reason), missing: [], options: [] });
  }
  // The card's fiat value: the prechecks fetch prices only for fiat amounts, so read ETH's here if needed.
  if (chain && outcome.draft.kind === "send" && chain.pricesUsd.ETH == null) {
    const eth = await deps.platform.prices
      .get()
      .then((r) => r.prices.find((p) => p.symbol === "ETH" && !p.stale)?.usd ?? null, () => null);
    chain.pricesUsd.ETH = eth === null ? null : Number(eth);
  }
  const review = reviewCard(outcome.draft, reviewRecipient, chain, st.warnings);
  return done("8_draft", decision.rule, { kind: "draft", text: responses.draftReady(outcome.draft.kind === "swap" ? "swap" : "send"), draft: outcome.draft, review });
}

const usd = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** Step 9's card: from the draft and the slots, never from the model's text. */
export function reviewCard(draft: AgentDraft, recipient: ReviewRecipient | null, chain: ChainState | null, warnings: readonly Issue[]): ReviewCard {
  if (draft.kind === "send") {
    const p = draft.preview as SendDraft & { estimatedFee?: string; maxTotal?: string };
    const price = chain?.pricesUsd.ETH ?? null;
    const to = recipient && recipient.address.toLowerCase() === p.to.toLowerCase() ? recipient : { label: "new address" as const, name: null, address: p.to };
    return {
      action: "send",
      button: "Sign and send",
      recipient: to,
      amount: p.amount,
      token: "ETH",
      tokenOut: null,
      expectedOut: null,
      fiatValue: price ? usd(Number(p.amount) * price) : null,
      estimatedFee: p.estimatedFee ? `${p.estimatedFee} ETH` : null,
      maxTotal: p.maxTotal ? `${p.maxTotal} ETH` : null,
      warnings: [...warnings],
    };
  }
  if (draft.kind === "batch") {
    throw new Error("Batch drafts are handled by turnV2.");
  }
  const q = draft.preview.quote;
  return {
    action: "swap",
    button: "Sign and swap",
    recipient: null,
    amount: q.amountIn,
    token: q.tokenIn.symbol,
    tokenOut: q.tokenOut.symbol,
    expectedOut: `${q.amountOut} ${q.tokenOut.symbol}`,
    fiatValue: Number.isFinite(draft.preview.valueUsd) ? usd(draft.preview.valueUsd) : null,
    estimatedFee: null,
    maxTotal: null,
    warnings: [...warnings],
  };
}

// formatSlotValue / shortAddress are re-exported for the UI's own rendering of review cards.
export { formatSlotValue, shortAddress };
export type { Parent };
