// @pipeline intent
/**
 * classifyIntent(raw) -> IntentResult: the whole intent layer for one user prompt.
 *
 *   1. scrubSecrets on the FULL raw prompt (phrases, keys, keystores -> "<SECRET>")
 *   2. cap the text classified at MAX_INPUT_CHARS (flag input_truncated)
 *   3. planTasks: split, normalise, classify each piece (blocks 0–4)
 *   4. stopgap: crypto-for-crypto buy/sell -> swap_tokens (see stopgap.ts)
 *   5. slots per task (pipeline/slots), clarifying question per task
 *   6. conditional -> unsupported; a secret anywhere -> every task sensitive, no slots
 *   7. spans mapped back to the raw prompt; result validated with zod
 *
 * Never throws on user text: an internal failure returns status "unknown" (or "sensitive" if a
 * secret was seen) with the internal_error flag, and logs the error without the prompt.
 * Assets load lazily on the first call and are cached (getIntentModel).
 */
import { z } from "zod";
import taxonomyJson from "../../../assets/config/taxonomy.json";
import {
  IntentResult,
  LEAF_INTENTS,
  Mode,
  PARENT_INTENTS,
  worstStatus,
  type IntentStatus,
  type IntentTask,
  type Leaf,
  type Parent,
} from "../../schemas/intent";
import { logger } from "../../utils/logger";
import { slotsForTask } from "../slots";
import { nodeAssetSource, type AssetSource } from "./assets";
import type { Decision } from "./decision";
import type { EncoderOptions } from "./encoder";
import { getIntentModel } from "./model";
import type { NormaliseFlags } from "./normalise";
import { scrubSecrets, type ScrubResult } from "./secrets";
import { planTasks } from "./splitter";
import { isBuySellSwap, relabelAsSwap } from "./stopgap";

// ---------------------------------------------------------------- taxonomy

const Taxonomy = z.object({
  version: z.string(),
  intents: z.record(z.string(), z.object({ parent: z.enum(PARENT_INTENTS), mode: Mode, describe: z.string().min(1) })),
});
const TAXONOMY = Taxonomy.parse(taxonomyJson);
{
  const names = Object.keys(TAXONOMY.intents);
  if (names.length !== LEAF_INTENTS.length || !LEAF_INTENTS.every((l) => names.includes(l))) {
    throw new Error("taxonomy.json does not list exactly the 44 leaf intents of schemas/intent.ts");
  }
}
const tax = (intent: string) => TAXONOMY.intents[intent]!;

// ---------------------------------------------------------------- configuration

export const MAX_INPUT_CHARS = 2000;

let configured: { assets: AssetSource; opts: EncoderOptions } | null = null;

/** Where the model's files come from. Node defaults to backend/assets; the worker passes urlAssetSource("/agent-assets"). */
export function configureIntent(assets: AssetSource, opts: EncoderOptions = {}): void {
  configured = { assets, opts };
}

// ---------------------------------------------------------------- warm-up

/** Prompts that run every normaliser pattern (URL, address, hash, ENS, time, amount, ticker, slang). */
const WARM_UP = [
  "check my balance and then swap 1 ETH to USDC on 2026-11-21 at 9am, see https://example.org",
  "pls sned $50 of eth to 0x52908400098527886E0F7030069857D2E4169EE7 every friday; status of 0x5c504ed432cb51138bcf09aa5e8a410dd4a1e204ef84bfed1be16dfba1b22060",
  "remind me tmrw to pay 10% of my LINK to vitalik.eth, whats my balnce",
];
const warmed = new WeakSet<object>();

/**
 * V8 compiles the normaliser's large Unicode regexes on first use and again into native code on
 * the next use (~250 ms each time). Running the whole layer twice at load moves that cost off
 * the user's first prompts.
 */
async function warmUp(model: Awaited<ReturnType<typeof getIntentModel>>): Promise<void> {
  if (warmed.has(model)) return;
  warmed.add(model);
  for (let round = 0; round < 2; round++) {
    for (const p of WARM_UP) {
      scrubSecrets(p);
      const plan = await planTasks(p, (t) => model.classifyKept(t));
      for (const t of plan.tasks) slotsForTask(t, p);
    }
  }
}

// ---------------------------------------------------------------- helpers

const NORMALISER_FLAGS: Record<keyof NormaliseFlags, string> = {
  nfkc_changed: "nfkc",
  zero_width_removed: "zero_width",
  confusables_replaced: "confusables",
  fuzzy_corrections: "typos_fixed",
};

/** "Did you want to X or Y?" from the top alternatives; safety intents are never offered. */
function ambiguityQuestion(alternatives: Decision["alternatives"]): string {
  const options = alternatives
    .filter((a) => tax(a.intent).parent !== "F_security" && a.intent !== "out_of_scope")
    .slice(0, 2)
    .map((a) => tax(a.intent).describe);
  return options.length === 2 ? `Did you want to ${options[0]} or ${options[1]}?` : "Could you say that another way?";
}

const clamp01 = (x: number) => Math.min(1, Math.max(0, x));

/** An error message is logged only if it holds none of the user's text. */
function safeMessage(e: unknown, raw: string): string {
  const msg = (e instanceof Error ? e.message : String(e)).slice(0, 300);
  const n = Math.min(12, raw.length);
  if (n >= 4) {
    for (let i = 0; i + n <= raw.length; i++) if (msg.includes(raw.slice(i, i + n))) return "[withheld: the message contained user text]";
  }
  return msg;
}

function fallback(found: boolean): IntentResult {
  return IntentResult.parse({
    status: found ? "sensitive" : "unknown",
    multi_intent: false,
    sequencing: "single",
    tasks: [],
    input_flags: found ? ["contains_secret", "internal_error"] : ["internal_error"],
    model_version: "unavailable",
  });
}

// ---------------------------------------------------------------- classifyIntent

export async function classifyIntent(raw: string, opts: { assets?: AssetSource } = {}): Promise<IntentResult> {
  let scrub: ScrubResult | null = null;
  try {
    scrub = scrubSecrets(raw);
    const secret = scrub.found.length > 0;
    const inputFlags = new Set<string>(secret ? ["contains_secret"] : []);

    let text = scrub.text;
    if (text.length > MAX_INPUT_CHARS) {
      let cut = MAX_INPUT_CHARS;
      if (/[\ud800-\udbff]/.test(text[cut - 1]!)) cut--; // don't split an emoji
      text = text.slice(0, cut);
      inputFlags.add("input_truncated");
    }

    // The configured source keeps its options (wasmPaths) when it is also passed explicitly.
    const source = opts.assets ? { assets: opts.assets, opts: opts.assets === configured?.assets ? configured.opts : {} } : (configured ??= { assets: nodeAssetSource(), opts: {} });
    const model = await getIntentModel(source.assets, source.opts);
    await warmUp(model);

    if (!text.trim()) {
      inputFlags.add("empty_input");
      return IntentResult.parse({
        status: secret ? "sensitive" : "unknown",
        multi_intent: false,
        sequencing: "single",
        tasks: [],
        input_flags: [...inputFlags].sort(),
        model_version: model.modelVersion,
      });
    }

    const plan = await planTasks(text, (t) => model.classifyKept(t));
    if (plan.splitUndone) inputFlags.add("split_undone");
    if (plan.tooManyTasks) inputFlags.add("too_many_tasks");
    const toRaw = (s: [number, number]) => scrub!.toRawSpan(s[0], s[1]);

    const tasks: IntentTask[] = plan.tasks.map((planned) => {
      for (const [k, v] of Object.entries(planned.normalised.flags)) if (v) inputFlags.add(NORMALISER_FLAGS[k as keyof NormaliseFlags]);
      const task = isBuySellSwap(planned.classification, planned.normalised)
        ? { ...planned, classification: relabelAsSwap(planned.classification) }
        : planned;
      const d = task.classification.decision;

      // a secret anywhere: nothing is filled or echoed, every task is sensitive;
      // a conditional is unsupported, and unsupported tasks get no slots either
      const filled = secret || plan.sequencing === "conditional" ? null : slotsForTask(task, text);
      let status: IntentStatus = filled?.status ?? d.status;
      const flags = [...d.flags, ...(filled?.flags ?? [])];
      if (task.inherited) flags.push("inherited_intent");
      if (plan.sequencing === "conditional") {
        status = worstStatus(status, "unsupported");
        flags.push("conditional");
      }
      if (secret) status = "sensitive";

      const clarify = status === "ambiguous" ? ambiguityQuestion(d.alternatives) : status === "needs_info" ? (filled?.clarify ?? null) : null;
      return {
        order: task.order,
        intent: d.intent as Leaf,
        parent: tax(d.intent).parent as Parent,
        mode: tax(d.intent).mode,
        confidence: clamp01(d.confidence),
        status,
        flags,
        alternatives: status === "ambiguous" ? d.alternatives.slice(0, 3).map((a) => ({ intent: a.intent as Leaf, confidence: clamp01(a.confidence) })) : [],
        clarify,
        slots: Object.fromEntries(Object.entries(filled?.slots ?? {}).map(([k, v]) => [k, { ...v, span: toRaw(v.span) }])),
        missing: filled?.missing ?? [],
        span: toRaw(task.span),
      };
    });

    const dropped: Record<string, number> = {};
    for (const p of plan.tasks) for (const [l, v] of Object.entries(p.classification.dropped ?? {})) dropped[l] = Math.max(dropped[l] ?? 0, v);
    return IntentResult.parse({
      status: tasks.reduce<IntentStatus>((s, t) => worstStatus(s, t.status), "ok"),
      multi_intent: tasks.length > 1,
      sequencing: plan.sequencing,
      tasks,
      input_flags: [...inputFlags].sort(),
      model_version: model.modelVersion,
      ...(Object.keys(dropped).length ? { dropped } : {}),
    });
  } catch (e) {
    logger.error("classifyIntent failed", { error: e instanceof Error ? e.name : typeof e, message: safeMessage(e, raw) });
    return fallback(scrub !== null && scrub.found.length > 0);
  }
}
