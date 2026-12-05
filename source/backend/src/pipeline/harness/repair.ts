/**
 * Step 6: validating the model's reply, and the repair message for format errors
 * (docs/tasks/harness-pipeline.md §4 step 6, "Validation" and "Repair retries").
 *
 * validatePlan() checks in this order and returns the FIRST error:
 *   1. JSON parse                       NOT_JSON
 *   2. zod strict schema (LlmPlan)       SCHEMA / MISSING_FIELD / EXTRA_FIELD
 *   3. unknown tools                     UNKNOWN_TOOL (a write-like unknown name: WRITE_AS_TOOL, step 6)
 *   4. literal values in args or text    LITERAL_VALUE
 *   5. refs to slots that don't exist    UNKNOWN_REF
 *   +  more calls than the budget left   BUDGET
 *
 * repairReason() fills a fixed template with OUR field paths, tool names and slot names only. It
 * never quotes the model's output (not even an unknown field's name), and is at most 200 characters.
 *
 * Never repaired and never explained to the model: plan <-> slot mismatch, policy, security flags.
 */
import type { z } from "zod";
import { LlmPlan, SLOT_REF, SLOT_REF_IN_TEXT, type LlmToolCall } from "../../schemas/harness";
import { literalValueReason, toolArgsReason, unknownRefReason } from "../../tools/llm/reasons";

export const PLAN_ERROR_CODES = [
  "NOT_JSON",
  "SCHEMA",
  "MISSING_FIELD",
  "EXTRA_FIELD",
  "UNKNOWN_TOOL",
  "TOOL_ARGS",
  "LITERAL_VALUE",
  "UNKNOWN_REF",
  "WRITE_AS_TOOL",
  "BUDGET",
] as const;
export type PlanErrorCode = (typeof PLAN_ERROR_CODES)[number];

export interface PlanError {
  code: PlanErrorCode;
  /** Our field path, e.g. "args.to" or "calls[0].args". */
  path?: string;
  expected?: string;
  /** TOOL_ARGS: one of OUR tool names. */
  tool?: string;
  /** BUDGET: how many calls are still allowed. */
  n?: number;
}

export interface PlanContext {
  /** Tool names offered on this turn. */
  tools: readonly string[];
  /** Slot names of the current request. */
  slots: readonly string[];
  /** Tool calls still allowed on this turn. */
  callsLeft: number;
  /** Ids already used on this turn (ids must be unique). */
  usedIds?: ReadonlySet<string>;
  /** When true (public web search results were used), final explanatory text may cite public dollar/token amounts. */
  allowPublicTextAmounts?: boolean;
  /** When true (on-device local model), literal values in proposals/tools/text are allowed without slot-ref masking. */
  allowLiterals?: boolean;
}

export type PlanCheck = { ok: true; plan: LlmPlan } | { ok: false; error: PlanError };

const MAX_REASON = 200;
const cap = (s: string) => (s.length <= MAX_REASON ? s : `${s.slice(0, MAX_REASON - 1)}…`);

/** The fixed message sent back to the model after a format error. */
export function repairMessage(reason: string): string {
  return `Your previous reply could not be used: ${reason} Reply again with one JSON object that matches the schema.`;
}

/** The reason, from fixed templates only. */
export function repairReason(err: PlanError, ctx: Pick<PlanContext, "tools" | "slots">): string {
  const path = err.path ?? "reply";
  switch (err.code) {
    case "NOT_JSON":
      return "Your reply was not valid JSON. Reply with one JSON object only, no other text.";
    case "SCHEMA":
      return cap(`\`${path}\`: expected ${err.expected ?? "a valid value"}.`);
    case "MISSING_FIELD":
      return cap(`\`${path}\` is required.`);
    case "EXTRA_FIELD":
      return cap(`\`${path}\` is not allowed. Remove it.`);
    case "UNKNOWN_TOOL":
      return cap(`There is no tool with that name. Use only: ${ctx.tools.length ? ctx.tools.join(", ") : "(no tools on this turn)"}.`);
    case "TOOL_ARGS":
      return toolArgsReason(err.tool ?? "the tool", path, err.expected ?? "a valid value");
    case "LITERAL_VALUE":
      return literalValueReason(path, ctx.slots);
    case "UNKNOWN_REF":
      return unknownRefReason(path, ctx.slots);
    case "WRITE_AS_TOOL":
      return 'Tools can only read. To send or swap, reply with type "proposal".';
    case "BUDGET":
      return cap(`Too many tool calls. Use at most ${err.n ?? 0}, or answer with what you have.`);
  }
}

// ---- validation -------------------------------------------------------------------------------

/** `a.b[0].c` from a zod path. Keys come from our schema; unknown keys are never put in a path. */
function pathOf(path: readonly PropertyKey[]): string {
  let out = "";
  for (const p of path) out += typeof p === "number" ? `[${p}]` : `${out ? "." : ""}${String(p)}`;
  return out || "reply";
}

const DISCRIMINATOR_VALUES: Record<string, string> = {
  type: '"final", "tool_calls" or "proposal"',
  action: '"transfer", "swap" or "schedule"',
};

function zodError(err: z.ZodError): PlanError {
  const issue = err.issues[0]!;
  const path = pathOf(issue.path);
  switch (issue.code) {
    case "unrecognized_keys":
      return { code: "EXTRA_FIELD", path: `${path === "reply" ? "" : `${path}.`}<unknown field>` };
    case "invalid_type":
      if (/received undefined/.test(issue.message)) return { code: "MISSING_FIELD", path };
      return { code: "SCHEMA", path, expected: `a ${issue.expected}` };
    case "invalid_union": {
      const last = issue.path[issue.path.length - 1];
      const key = typeof last === "string" ? last : issue.path.length === 0 ? "type" : "";
      const disc = DISCRIMINATOR_VALUES[key];
      if (disc) return { code: "SCHEMA", path: issue.path.length ? path : "type", expected: disc };
      return { code: "SCHEMA", path, expected: "one of the allowed shapes" };
    }
    case "invalid_value":
      return { code: "SCHEMA", path, expected: issue.values.map((v) => JSON.stringify(v)).join(" or ") };
    case "too_small":
      return { code: "SCHEMA", path, expected: issue.origin === "array" ? `at least ${issue.minimum} item(s)` : "a non-empty value" };
    case "too_big":
      return { code: "SCHEMA", path, expected: issue.origin === "array" ? `at most ${issue.maximum} item(s)` : "a shorter value" };
    default:
      return { code: "SCHEMA", path, expected: "a valid value" };
  }
}

/** One fenced ```json block is accepted; prose around JSON is not. */
function parseJson(raw: string): { ok: true; value: unknown } | { ok: false } {
  let text = raw.trim();
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n?```$/.exec(text);
  if (fenced) text = fenced[1]!.trim();
  if (!text.startsWith("{")) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

const WRITE_LIKE = /send|transfer|swap|sign|broadcast|approve|schedule|pay|withdraw|bridge|stake|execute/i;

const LITERAL_ADDRESS = /0x[0-9a-fA-F]{40}/;
const LITERAL_ENS = /(?<![\w.-])[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)*\.eth(?![\w-])/i;
/** A string that is only an amount: "0.5", "$20", "1,000", "15%". */
const LITERAL_AMOUNT_STRING = /^\s*[$₹€£]?\s*\d[\d,]*(?:\.\d+)?\s*%?\s*$/;
/** An amount in free text: "$20", "0.5 ETH", "100 usdc". */
const AMOUNT_IN_TEXT = /[$₹€£]\s?\d|\b\d[\d,]*(?:\.\d+)?\s?(?:eth|weth|usdc|usdt|dai|link|wei|gwei)\b/i;

const isRef = (s: string) => SLOT_REF.test(s);

/** Every string or number in a value, with its path. */
function leaves(value: unknown, path: string, out: { path: string; value: string | number }[] = []): typeof out {
  if (typeof value === "string" || typeof value === "number") out.push({ path, value });
  else if (Array.isArray(value)) value.forEach((v, i) => leaves(v, `${path}[${i}]`, out));
  else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) leaves(v, `${path}.${safeKey(k)}`, out);
  return out;
}
/** Tool-arg keys come from the model; only plain short names are echoed. */
const safeKey = (k: string) => (/^[a-z_]{1,24}$/.test(k) ? k : "?");

function literalIn(text: string, wholeIsAmount: boolean, checkTextAmounts = true): boolean {
  if (isRef(text.trim())) return false;
  const bare = text.replace(SLOT_REF_IN_TEXT, " ");
  return LITERAL_ADDRESS.test(bare) || /0x[0-9a-fA-F]{64}/.test(bare) || LITERAL_ENS.test(bare) || (wholeIsAmount ? LITERAL_AMOUNT_STRING.test(bare) : checkTextAmounts && AMOUNT_IN_TEXT.test(bare));
}

function unknownRefIn(text: string, slots: readonly string[]): boolean {
  return [...text.matchAll(SLOT_REF_IN_TEXT)].some((m) => !slots.includes(m[1]!));
}

/** Validates one reply of the model. */
export function validatePlan(raw: string, ctx: PlanContext): PlanCheck {
  // 1
  const json = parseJson(raw);
  if (!json.ok) return { ok: false, error: { code: "NOT_JSON" } };
  // 2
  const parsed = LlmPlan.safeParse(json.value);
  if (!parsed.success) return { ok: false, error: zodError(parsed.error) };
  const plan = parsed.data;

  // 3 (and 6: a write-like unknown tool)
  if (plan.type === "tool_calls") {
    const seen = new Set(ctx.usedIds ?? []);
    for (const [i, c] of plan.calls.entries()) {
      if (!ctx.tools.includes(c.name)) {
        return { ok: false, error: { code: WRITE_LIKE.test(c.name) ? "WRITE_AS_TOOL" : "UNKNOWN_TOOL", path: `calls[${i}].name` } };
      }
      if (seen.has(c.id)) return { ok: false, error: { code: "SCHEMA", path: `calls[${i}].id`, expected: "an id not used before on this turn" } };
      seen.add(c.id);
    }
  }

  // 4 then 5
  const fields = fieldsOf(plan);
  if (!ctx.allowLiterals) {
    for (const f of fields) {
      if (typeof f.value === "number") return { ok: false, error: { code: "LITERAL_VALUE", path: f.path } };
      const checkTextAmounts = !(plan.type === "final" && f.path === "text" && ctx.allowPublicTextAmounts);
      if (f.refOnly ? !isRef(f.value) : literalIn(f.value, f.wholeIsAmount, checkTextAmounts)) {
        return { ok: false, error: { code: "LITERAL_VALUE", path: f.path } };
      }
    }
  }
  for (const f of fields) {
    if (typeof f.value === "string" && unknownRefIn(f.value, ctx.slots)) return { ok: false, error: { code: "UNKNOWN_REF", path: f.path } };
  }

  // budget
  if (plan.type === "tool_calls" && plan.calls.length > ctx.callsLeft) return { ok: false, error: { code: "BUDGET", n: Math.max(0, ctx.callsLeft) } };
  return { ok: true, plan };
}

interface Field {
  path: string;
  value: string | number;
  /** Proposal args: must be exactly one slot ref. */
  refOnly: boolean;
  /** Tool args are single values, so a bare number-like string is an amount. */
  wholeIsAmount: boolean;
}

function fieldsOf(plan: LlmPlan): Field[] {
  if (plan.type === "final") return [{ path: "text", value: plan.text, refOnly: false, wholeIsAmount: false }];
  if (plan.type === "proposal") {
    return Object.entries(plan.args)
      .filter((e): e is [string, string] => typeof e[1] === "string")
      .map(([k, v]) => ({ path: `args.${k}`, value: v, refOnly: true, wholeIsAmount: true }));
  }
  return plan.calls.flatMap((c: LlmToolCall, i) =>
    leaves(c.args, `calls[${i}].args`).map((l) => ({ ...l, refOnly: false, wholeIsAmount: true })),
  );
}
