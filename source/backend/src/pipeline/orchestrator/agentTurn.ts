/**
 * One agent turn through the security pipeline (PR #9's numbering):
 *
 *   step 2     Prompt Guard on the user's message ............ blocked -> decider "block"
 *   steps 3-6  tool loop (loop.ts), with Prompt Guard on every tool result before the model sees it
 *   step 7     Alignment Check on the trace, only if a tool was used
 *   step 8     decider (rules) -> respond | block | ask_user | call_llm_again (rerun steps 3-7)
 *              | prepare_tx_now / prepare_tx_scheduled for a send or swap proposal that passed the policy
 *
 * On prepare_tx_now the worker asks the sidecar to prepare a draft (nothing signed) for the wallet and
 * account selected in the UI, and checks it matches the proposal (draft.ts). Scheduled payments are not
 * prepared by the agent yet. Step 9 (approve + sign) stays with the user; the model can never sign.
 *
 * Checks never stop the user by failing: a missing model (failedOpen) or a check that crashes
 * (sidecar down, broken config) lets the turn go on, and the result lists it in skippedChecks.
 * Only a real finding from a check in "on" mode blocks.
 */
import type { Platform } from "../../platform/types";
import type { AlignmentResult } from "../../security/alignmentCheck";
import type { GuardResult } from "../../security/promptGuard";
import { DEFAULT_CONFIG, type SecurityConfig } from "../../security/switches";
import { WEB_SEARCH_TOOL } from "../../tools/info";
import { cleanMessage, hideTools, type ToolRegistry } from "../../tools/registry";
import type { ModelClient } from "../planner/model";
import { finalAnswerText, toAlignmentTrace, toolOutputText } from "./alignmentTrace";
import { decide, DeciderInput, type Decision } from "./decider";
import { prepareDraft, type AgentContext, type AgentDraft } from "./draft";
import { runTurn, type TraceEntry, type TurnLimits } from "./loop";

/** Hard cap on loop runs per message, whatever policy.maxLlmRetries says in the config file. */
export const MAX_ATTEMPTS = 5;

export interface AgentTurnResult {
  decision: Decision;
  /** The answer, only when the decision is "respond". */
  text?: string;
  /** Tool calls of the last attempt (what the model did, for the UI). */
  trace: TraceEntry[];
  attempts: number;
  /** Results of the checks that ran: the input check, and those of the last attempt. */
  checks: { input: GuardResult | null; toolOutputs: GuardResult[]; alignment: AlignmentResult | null };
  /** Checks that could not run, in plain words. Empty when everything was checked. */
  skippedChecks: string[];
  /** The prepared draft, only when the decision is "prepare_tx_now". The UI shows it for the user to sign. */
  draft?: AgentDraft;
}

export async function runAgentTurn(opts: {
  model: ModelClient;
  registry: ToolRegistry;
  security: Platform["security"];
  message: string;
  limits?: TurnLimits;
  /** Needed to prepare drafts. Without it (or without ctx) a cleared proposal becomes ask_user. */
  drafts?: Platform["drafts"];
  /** The wallet and account selected in the UI. */
  ctx?: AgentContext;
  /** Show web.search to the model on this turn. Off by default; the intent layer turns it on (tools/info.ts WEB_SEARCH_INTENTS). */
  allowWebSearch?: boolean;
}): Promise<AgentTurnResult> {
  const { security, message } = opts;
  const registry = opts.allowWebSearch ? opts.registry : hideTools(opts.registry, [WEB_SEARCH_TOOL]);
  const skippedChecks: string[] = [];
  const checks: AgentTurnResult["checks"] = { input: null, toolOutputs: [], alignment: null };

  /** Runs one check. Never throws: a crash or a missing model is recorded and the turn goes on. */
  async function check<R extends { failedOpen: boolean; error?: string }>(name: string, run: () => Promise<R>): Promise<R | null> {
    try {
      const r = await run();
      if (r.failedOpen) skippedChecks.push(cleanMessage(`${name} was skipped: ${r.error ?? "model unavailable"}`));
      return r;
    } catch (e) {
      skippedChecks.push(cleanMessage(`${name} could not run: ${e instanceof Error ? e.message : String(e)}`));
      return null;
    }
  }

  let cfg: SecurityConfig;
  try {
    cfg = await security.config();
  } catch (e) {
    cfg = DEFAULT_CONFIG;
    skippedChecks.push(cleanMessage(`security config could not be loaded, defaults used: ${e instanceof Error ? e.message : String(e)}`));
  }
  const finish = (decision: Decision, rest: { text?: string; draft?: AgentDraft; trace: TraceEntry[]; attempts: number }): AgentTurnResult => ({
    decision,
    ...rest,
    checks,
    skippedChecks: [...new Set(skippedChecks)], // a retry can skip the same check again
  });
  /** Replaces the decider's verdict after it ran, keeping its policy results for the audit. */
  const instead = (d: Decision, action: "block" | "ask_user", rule: string, reason: string): Decision => ({ ...d, action, rule, reason });

  // Step 2
  checks.input = await check("Prompt Guard (your message)", () => security.guard(message, "prompt_guard_input"));
  if (checks.input?.blocked) {
    return finish(decide(DeciderInput.parse({ security: { promptGuardBlocked: true } }), cfg), { trace: [], attempts: 0 });
  }

  // Steps 3-7, rerun while the decider asks for it
  for (let attempts = 1; ; attempts++) {
    checks.toolOutputs = [];
    checks.alignment = null;
    const turn = await runTurn({
      model: opts.model,
      registry,
      messages: [{ role: "user", content: message }],
      limits: opts.limits,
      inspectToolResult: async (entry) => {
        const r = await check("Prompt Guard (tool output)", () => security.guard(toolOutputText(entry), "prompt_guard_tool_output"));
        if (r) checks.toolOutputs.push(r);
        return { stop: r?.blocked === true, message: "A tool output was flagged as a possible injection." };
      },
    });
    const toolOutputGuardBlocked = turn.status === "stopped" && turn.reason === "TOOL_OUTPUT_BLOCKED";

    // Step 7: only when a tool was used (that is where untrusted text enters)
    let alignmentBlocked = false;
    if (turn.status === "answered" && turn.trace.length > 0) {
      checks.alignment = await check("Alignment Check", () => security.align(toAlignmentTrace(message, turn.trace, finalAnswerText(turn.text, turn.proposal))));
      alignmentBlocked = checks.alignment?.blocked === true;
    }

    // Step 8
    const decision = decide(
      DeciderInput.parse({
        security: { promptGuardBlocked: false, toolOutputGuardBlocked, alignmentBlocked },
        llm: {
          attempts,
          outputValid: turn.status === "answered" || toolOutputGuardBlocked,
          ...(turn.status === "stopped" && !toolOutputGuardBlocked ? { error: turn.message } : {}),
        },
        ...(turn.status === "answered" ? { proposal: turn.proposal ?? { kind: "answer", text: turn.text } } : {}),
      }),
      cfg,
    );

    if (decision.action === "call_llm_again" && attempts >= MAX_ATTEMPTS) {
      const capped: Decision = { ...decision, action: "ask_user", rule: "llm.max_attempts", reason: "Could not make a usable plan. Ask the user to rephrase." };
      return finish(capped, { trace: turn.trace, attempts });
    }
    if (decision.action !== "call_llm_again") {
      const at = { trace: turn.trace, attempts };
      if (decision.action === "prepare_tx_scheduled") {
        return finish(instead(decision, "ask_user", "draft.scheduled_unsupported", "Scheduled payments are not supported by the agent yet."), at);
      }
      if (decision.action === "prepare_tx_now") {
        const proposal = turn.status === "answered" ? turn.proposal : undefined;
        if (!proposal) return finish(instead(decision, "block", "draft.no_proposal", "Nothing to prepare."), at); // decider bug guard
        if (!opts.ctx || !opts.drafts) return finish(instead(decision, "ask_user", "draft.no_account", "Select an account first."), at);
        const out = await prepareDraft(opts.drafts, proposal, opts.ctx);
        return out.ok ? finish(decision, { ...at, draft: out.draft }) : finish(instead(decision, out.action, out.rule, out.reason), at);
      }
      const text = decision.action === "respond" && turn.status === "answered" ? turn.text : undefined;
      return finish(decision, { ...(text !== undefined ? { text } : {}), trace: turn.trace, attempts });
    }
  }
}
