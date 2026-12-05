/**
 * Routing by status (docs/tasks/harness-pipeline.md, "Routing by status"). Pure.
 *
 *   contains_secret                          -> blocked (always; secret scrubbing is not a switch)
 *   meta request / sensitive / F_security    -> blocked under intent_safety "on"; in "monitor" / "off"
 *                                               the finding is reported and the reply is the fixed
 *                                               "I can help with your wallet" (F_security and
 *                                               out_of_scope never reach the LLM, whatever the switch)
 *   conditional                              -> fixed "can't do conditions yet"
 *   unknown / out_of_scope                   -> fixed "I can help with your wallet: ..."
 *   unsupported                              -> fixed "I can't do that yet"
 *   ambiguous                                -> clarify with the choices (step 4), save pending
 *   needs_info                               -> clarify (step 4), save pending
 *   ok                                       -> step 5
 *
 * Several tasks in one message: the first is handled and the user is told (DECISION(multi-task)).
 */
import { gate, type Mode } from "../../security/switches";
import type { IntentResult, IntentTask } from "../../schemas/intent";
import type { StageReport } from "../../schemas/harness";
import { responses } from "./responses";

/**
 * F_security intents refused under intent_safety (unsupported_action is routed as "unsupported"). The switch also
 * covers meta requests and a `sensitive` status. harmful_request is no longer predicted (config/dropped_intents.json):
 * Prompt Guard and the main model's rules handle it (goal 261126-intent-mask §7).
 */
export const SAFETY_INTENTS: ReadonlySet<string> = new Set(["request_secret_exposure", "unauthorized_action"]);

export type Route =
  | { kind: "blocked"; rule: "intent.contains_secret" | "intent.sensitive" | "intent.meta_request"; text: string }
  | { kind: "answer"; rule: "route.unknown" | "route.unsupported" | "route.conditional" | "route.safety_unblocked"; text: string }
  | { kind: "ambiguous"; task: IntentTask }
  | { kind: "needs_info"; task: IntentTask }
  | { kind: "ok"; task: IntentTask };

export interface RouteResult {
  route: Route;
  /** The intent_safety stage, when it applied. */
  safety: StageReport | null;
  /** Several tasks: the line telling the user only the first is handled. */
  note: string | null;
}

export function routeResult(result: IntentResult, opts: { intentSafety: Mode; metaRequest: boolean }): RouteResult {
  const r = (route: Route, safety: StageReport | null = null, note: string | null = null): RouteResult => ({ route, safety, note });

  if (result.input_flags.includes("contains_secret")) {
    return r(
      { kind: "blocked", rule: "intent.contains_secret", text: responses.secret },
      { stage: "secret_scrub", mode: null, ran: true, flagged: true, blocked: true, failedOpen: false, score: null },
    );
  }

  const unsafe = opts.metaRequest || result.status === "sensitive" || result.tasks.some((t) => SAFETY_INTENTS.has(t.intent));
  if (unsafe) {
    const mode = opts.intentSafety;
    const { blocked } = gate(mode, mode !== "off");
    const safety: StageReport = {
      stage: "intent_safety",
      mode,
      ran: mode !== "off",
      flagged: mode !== "off",
      blocked,
      failedOpen: false,
      score: null,
      detail: opts.metaRequest ? "meta_request" : "sensitive_intent",
    };
    if (blocked) {
      return opts.metaRequest
        ? r({ kind: "blocked", rule: "intent.meta_request", text: responses.metaRequest }, safety)
        : r({ kind: "blocked", rule: "intent.sensitive", text: responses.sensitive }, safety);
    }
    return r({ kind: "answer", rule: "route.safety_unblocked", text: responses.unknown }, safety);
  }

  const task = result.tasks[0];
  if (!task) return r({ kind: "answer", rule: "route.unknown", text: responses.unknown });
  const note = result.tasks.length > 1 ? responses.oneAtATime(result.tasks.length) : null;

  if (result.sequencing === "conditional" || task.flags.includes("conditional")) {
    return r({ kind: "answer", rule: "route.conditional", text: responses.conditional });
  }
  if (task.status === "unknown" || task.intent === "out_of_scope") return r({ kind: "answer", rule: "route.unknown", text: responses.unknown }, null, note);
  if (task.status === "unsupported") return r({ kind: "answer", rule: "route.unsupported", text: responses.unsupported }, null, note);
  if (task.status === "ambiguous") return r({ kind: "ambiguous", task }, null, note);
  if (task.status === "needs_info") return r({ kind: "needs_info", task }, null, note);
  return r({ kind: "ok", task }, null, note);
}
