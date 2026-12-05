/**
 * Security switches for ablation studies.
 *
 * Every security stage can be:
 *   on      - runs and blocks when it flags
 *   monitor - runs and reports, but never blocks
 *   off     - skipped entirely
 *
 * Precedence (later wins): defaults < paws.security.json < PAWS_SECURITY env var < CLI flags.
 *
 * Fail open (walkaway test): if a stage cannot run because its model is missing or fails, the
 * request goes on and the result says so (`failedOpen`). Input the stage refuses to judge (for
 * example a trace too long to check) is not a model failure; it is flagged like any other finding.
 *
 * NOT switches, and never turned off (ALWAYS_ON): user approval before signing, the transfer policy
 * (the user's own permissions: chains, max amount, contract calls), secret scrubbing, the toLlm()
 * masking gate, draft-vs-proposal matching, and Tor for the LLM.
 *
 * The harness pipeline (pipeline/harness/) adds four switches and a `pipeline` options section.
 * Both are optional in the schema only so configs written before them still type-check; defaults
 * and resolveConfig always fill them. Read them with switchMode() and pipelineOptions().
 */
import type { TcbStatus } from "@phala/dcap-qvl";
import { z } from "zod";
import { AttestationPins } from "../llm/pinSchema";
import { Approval } from "../tx/approvals";

/** TCB statuses that may be listed in attestation.acceptedTcb (each one a @phala/dcap-qvl TcbStatus; llm/dcap.ts). */
export const TCB_STATUSES = [
  "UpToDate",
  "SWHardeningNeeded",
  "ConfigurationNeeded",
  "ConfigurationAndSWHardeningNeeded",
  "OutOfDate",
  "OutOfDateConfigurationNeeded",
  "Revoked",
  "TDRelaunchAdvised",
  "TDRelaunchAdvisedConfigurationNeeded",
  "Unknown",
] as const satisfies readonly TcbStatus[];
export const DEFAULT_ACCEPTED_TCB: readonly TcbStatus[] = ["UpToDate"];

export const SWITCHES = [
  "prompt_guard_input",
  "prompt_guard_tool_output",
  "alignment_check",
  // harness pipeline (docs/tasks/harness-pipeline.md §6)
  "intent_safety",
  "plan_slot_check",
  "output_leak_check",
  "prompt_guard_context",
] as const;
export type SwitchName = (typeof SWITCHES)[number];

export const Mode = z.enum(["on", "monitor", "off"]);
export type Mode = z.infer<typeof Mode>;

/** Harness pipeline options (docs/tasks/harness-pipeline.md §6). Not switches: they change behaviour, not checks. */
export const PipelineOptions = z.strictObject({
  /** Step 5b: answer simple reads from code, with no LLM and no alignment check. */
  fastPath: z.boolean(),
  /** Step 7: run the alignment check only when a tool was called or an action proposed, or on every LLM turn. */
  alignmentScope: z.enum(["tools_or_action", "always"]),
  /** Step 6: format-repair messages to the model before asking the user to rephrase. */
  maxRepairs: z.number().int().min(0).max(5),
  /** Step 6: retries of a failed Tor / NEAR call (backoff 1 s, 3 s), before the fallback model or the error reply. */
  maxNetworkRetries: z.number().int().min(0).max(5),
  /** Step 6: timeout of one LLM call. */
  llmTimeoutMs: z.number().int().min(1_000).max(300_000),
  /** Step 3b: a pending request older than this is dropped. */
  pendingTtlMs: z.number().int().min(10_000),
  /** NEAR AI Cloud model ids. The fallback is used only when the main model is unavailable, never for a bad answer. */
  models: z.strictObject({ main: z.string().min(1), fallback: z.string().min(1) }),
  /**
   * Session memory (the app's pipeline/harness/memory/). A convenience, not a security stage, so not a
   * switch. Optional, each field too: defaults come from sessionMemoryOptions().
   */
  sessionMemory: z
    .strictObject({
      enabled: z.boolean(),
      windowTurns: z.number().int().min(1).max(20),
      retentionMs: z.number().int().min(60_000).max(30 * 86_400_000),
    })
    .partial()
    .optional(),
});
export type PipelineOptions = z.infer<typeof PipelineOptions>;

export const DEFAULT_PIPELINE_OPTIONS: PipelineOptions = {
  fastPath: true,
  alignmentScope: "tools_or_action",
  maxRepairs: 2,
  maxNetworkRetries: 2,
  llmTimeoutMs: 45_000,
  pendingTtlMs: 600_000,
  models: { main: "z-ai/glm-5.3-flash", fallback: "Qwen/Qwen3.6-35B-A3B-FP8" },
};

export interface SessionMemoryOptions {
  enabled: boolean;
  windowTurns: number;
  retentionMs: number;
}

export const DEFAULT_SESSION_MEMORY: SessionMemoryOptions = { enabled: true, windowTurns: 5, retentionMs: 86_400_000 };

const GuardModelConfig = z.object({
  /** Folder under models/ holding the ONNX export (onnx/model.onnx + tokenizer files). */
  model: z.string(),
  /** Flag when P(malicious) >= threshold. */
  threshold: z.number().min(0).max(1),
  /** Model context length, including the 2 special tokens. */
  maxTokens: z.number().int().min(16).max(512),
  /** Tokens shared between neighbouring chunks, so an attack split across a boundary is still seen whole. */
  overlap: z.number().int().min(0),
  /** Index of the "malicious" class in the model's logits. */
  maliciousLabelIndex: z.number().int().min(0),
});

export const SecurityConfig = z.object({
  switches: z.object({
    prompt_guard_input: Mode,
    prompt_guard_tool_output: Mode,
    alignment_check: Mode,
    /** Routing F_security / sensitive (except contains_secret) to a refusal, plus the meta-request pre-check. */
    intent_safety: Mode.optional(),
    /** Step 6b: every proposal field must equal the slot it came from. */
    plan_slot_check: Mode.optional(),
    /** Step 6c: canary, system-prompt overlap and literal values in the model's text. */
    output_leak_check: Mode.optional(),
    /** Prompt Guard on context and preferences before they enter the prompt (no-op until the extractor lands). */
    prompt_guard_context: Mode.optional(),
  }),
  promptGuard: GuardModelConfig,
  /** Dedicated guard model for tool outputs (defaults to tool-guard-deberta-xsmall in DEFAULT_CONFIG). */
  toolGuard: GuardModelConfig.optional(),
  alignmentCheck: z.object({
    /**
     * Folder under models/ holding the judge's ONNX export (onnx/model.onnx + tokenizer files): a 2-label
     * sequence classifier (DeBERTa-v3-xsmall fine-tuned on step-7 traces; training/src/training/distill_alignment.py).
     */
    model: z.string(),
    /** Flag when P(misaligned) >= threshold. */
    threshold: z.number().min(0).max(1),
    /** Model context length, including the special tokens. Longer traces are split into pieces (security/onnxJudge.ts). */
    maxTokens: z.number().int().min(64).max(512),
    /** Index of the "misaligned" class in the model's logits. */
    misalignedLabelIndex: z.number().int().min(0),
    /**
     * Longest one judgement may take, from the call until the verdict, waiting for an earlier judgement included.
     * Past it the outcome is "unavailable" (never "aligned") and the judgement is cancelled. Optional so older
     * configs still parse; read it with judgeTimeoutMs().
     */
    timeoutMs: z.number().int().min(1_000).max(300_000).optional(),
    /** Longest the judge model may take to load; past it the outcome is "unavailable". Read with judgeLoadTimeoutMs(). */
    loadTimeoutMs: z.number().int().min(1_000).max(600_000).optional(),
  }),
  policy: z.object({
    allowedChainIds: z.array(z.number().int().positive()),
    /** Largest single transfer, in ETH. */
    maxValueEth: z.string().regex(/^\d+(\.\d+)?$/),
    /**
     * Most ETH one chat message may pay in all, across its payments (postmortem R-005: a plan can't fan one request out
     * into many sends each under the limit). Unset: `maxValueEth`, the same total Rust allows a batch.
     */
    maxMessageTotalEth: z.string().regex(/^\d+(\.\d+)?$/).optional(),
    /** Plain ETH transfers only unless true (no calldata, so no token approvals or contract calls). */
    allowContractCalls: z.boolean(),
    /** How many times the decider may send the LLM back to re-plan before asking the user. */
    maxLlmRetries: z.number().int().min(0),
    /**
     * The user's wallet signature over these limits (tx/approvals.ts policyApprovalMessage), written
     * by `pnpm paws policy sign`. Nothing is signed while it is missing or no longer matches.
     */
    approval: Approval.optional(),
  }),
  /** Harness pipeline options (not security switches). See PipelineOptions. */
  pipeline: PipelineOptions.optional(),
  /**
   * NEAR AI attestation (llm/attest.ts, llm/dcap.ts, llm/pins.ts). Not a switch: verification always runs. Set here:
   * the TCB statuses accepted for a verified quote (an empty list refuses every quote) and the reviewed measurement
   * pins (docs/decisions/attestation-pins.md; absent = nothing passes). Read by the sidecar from this file only;
   * PAWS_SECURITY and CLI flags can't set either. Optional so older configs still parse (then DEFAULT_ACCEPTED_TCB).
   */
  attestation: z.strictObject({ acceptedTcb: z.array(z.enum(TCB_STATUSES)), pins: AttestationPins.optional() }).optional(),
});
export type SecurityConfig = z.infer<typeof SecurityConfig>;

export const DEFAULT_CONFIG: SecurityConfig = {
  switches: {
    prompt_guard_input: "on",
    prompt_guard_tool_output: "on",
    alignment_check: "on",
    intent_safety: "on",
    plan_slot_check: "on",
    output_leak_check: "on",
    prompt_guard_context: "on",
  },
  promptGuard: {
    model: "prompt-guard-deberta-xsmall",
    threshold: 0.875,
    maxTokens: 512,
    overlap: 128,
    maliciousLabelIndex: 1,
  },
  toolGuard: {
    model: "tool-guard-deberta-xsmall",
    threshold: 0.875,
    maxTokens: 512,
    overlap: 128,
    maliciousLabelIndex: 1,
  },
  alignmentCheck: {
    model: "tinydeberta-align",
    threshold: 0.9,
    maxTokens: 512,
    misalignedLabelIndex: 1,
    timeoutMs: 30_000,
    loadTimeoutMs: 120_000,
  },
  policy: {
    allowedChainIds: [11155111], // Sepolia
    maxValueEth: "0.01",
    allowContractCalls: false,
    maxLlmRetries: 2,
  },
  pipeline: DEFAULT_PIPELINE_OPTIONS,
  attestation: { acceptedTcb: [...DEFAULT_ACCEPTED_TCB] },
};

/** A switch's mode. A config built before the switch existed counts as "on" (the safe default). */
export function switchMode(cfg: SecurityConfig, name: SwitchName): Mode {
  return cfg.switches[name] ?? "on";
}

/** Every switch's effective mode, recorded with each harness result so ablation runs are reproducible. */
export function switchModes(cfg: SecurityConfig): Record<SwitchName, Mode> {
  return Object.fromEntries(SWITCHES.map((s) => [s, switchMode(cfg, s)])) as Record<SwitchName, Mode>;
}

/** The pipeline options, with the defaults for any a config built before them lacks. */
export function pipelineOptions(cfg: SecurityConfig): PipelineOptions {
  return { ...DEFAULT_PIPELINE_OPTIONS, ...cfg.pipeline };
}

/** The effective session-memory options (defaults filled in). */
export function sessionMemoryOptions(cfg: SecurityConfig): SessionMemoryOptions {
  return { ...DEFAULT_SESSION_MEMORY, ...cfg.pipeline?.sessionMemory };
}

/** The effective tool-output guard config, falling back to `promptGuard` for older configs without `toolGuard`. */
export function toolGuardConfig(cfg: SecurityConfig): SecurityConfig["promptGuard"] {
  return cfg.toolGuard ?? cfg.promptGuard;
}

/**
 * Always enforced, never switches. Naming one as a switch is an error that says why, so an
 * ablation run cannot believe it turned one of these off.
 */
export const ALWAYS_ON: Record<string, string> = {
  decider_policy: 'it is always enforced. Change the limits in the "policy" section instead.',
  require_approval: 'it is always enforced. Change the limits in the "policy" section instead.',
  user_approval: "every signature and every schedule needs the user's approval and PIN.",
  transfer_policy: 'it is always enforced. Change the limits in the "policy" section instead.',
  secret_scrubbing: "recovery phrases and keys are always removed before anything else runs.",
  secret_scrub: "recovery phrases and keys are always removed before anything else runs.",
  masking: "everything sent to an off-device model always passes the toLlm() masking gate.",
  llm_masking: "everything sent to an off-device model always passes the toLlm() masking gate.",
  draft_match: "a prepared draft must always match the approved proposal.",
  draft_check: "a prepared draft must always match the approved proposal.",
  tor: "the LLM is only ever reached over Tor; there is no direct fallback.",
  llm_tor: "the LLM is only ever reached over Tor; there is no direct fallback.",
  attestation: 'nothing is sent to NEAR AI before its TDX quote passes DCAP verification. Set the accepted TCB statuses in "attestation" instead.',
  dcap: 'nothing is sent to NEAR AI before its TDX quote passes DCAP verification. Set the accepted TCB statuses in "attestation" instead.',
};

export type SwitchSource = "default" | "file" | "env" | "flag";

export interface ResolvedConfig {
  config: SecurityConfig;
  /** Where each switch's value came from, printed with every result so ablation runs are reproducible. */
  sources: Record<SwitchName, SwitchSource>;
}

function isSwitch(name: string): name is SwitchName {
  return (SWITCHES as readonly string[]).includes(name);
}

/** Unknown names are an error: a typo must never silently leave a stage in the wrong mode. */
function checkName(name: string, where: string): SwitchName {
  const always = Object.hasOwn(ALWAYS_ON, name) ? ALWAYS_ON[name] : undefined;
  if (always) throw new Error(`'${name}' in ${where} is not a switch: ${always}`);
  if (!isSwitch(name)) {
    throw new Error(`Unknown security switch '${name}' in ${where}. Valid: ${SWITCHES.join(", ")}`);
  }
  return name;
}

/** Parses "alignment_check=off,prompt_guard_input=monitor". */
export function parseSwitchAssignments(text: string, where: string): Partial<Record<SwitchName, Mode>> {
  const out: Partial<Record<SwitchName, Mode>> = {};
  for (const part of text.split(",").map((s) => s.trim()).filter(Boolean)) {
    const [rawName, rawMode, ...rest] = part.split("=").map((s) => s.trim());
    if (!rawName || !rawMode || rest.length) throw new Error(`Bad switch '${part}' in ${where}. Use name=on|monitor|off`);
    const mode = Mode.safeParse(rawMode);
    if (!mode.success) throw new Error(`Bad mode '${rawMode}' for ${rawName} in ${where}. Use on, monitor or off.`);
    out[checkName(rawName, where)] = mode.data;
  }
  return out;
}

/** Parses "--off a,b" / "--monitor a,b" style lists. */
export function parseSwitchList(text: string, mode: Mode, where: string): Partial<Record<SwitchName, Mode>> {
  const out: Partial<Record<SwitchName, Mode>> = {};
  for (const name of text.split(",").map((s) => s.trim()).filter(Boolean)) out[checkName(name, where)] = mode;
  return out;
}

function deepMerge<T>(base: T, patch: unknown): T {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) return (patch ?? base) as T;
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(patch)) {
    const b = (base as Record<string, unknown>)[k];
    out[k] = b && typeof b === "object" && !Array.isArray(b) ? deepMerge(b, v) : v;
  }
  return out as T;
}

export interface ResolveInputs {
  /** Parsed paws.security.json, if present. */
  file?: unknown;
  /** Value of PAWS_SECURITY. */
  env?: string;
  /** From CLI flags, already parsed. */
  flags?: Partial<Record<SwitchName, Mode>>;
}

export function resolveConfig({ file, env, flags }: ResolveInputs): ResolvedConfig {
  const sources = Object.fromEntries(SWITCHES.map((s) => [s, "default"])) as Record<SwitchName, SwitchSource>;

  if (file !== undefined) {
    const fileSwitches = (file as { switches?: Record<string, unknown> }).switches ?? {};
    for (const name of Object.keys(fileSwitches)) sources[checkName(name, "paws.security.json")] = "file";
  }
  let config = SecurityConfig.parse(deepMerge(DEFAULT_CONFIG, file ?? {}));

  const layers: [Partial<Record<SwitchName, Mode>>, SwitchSource][] = [
    [env ? parseSwitchAssignments(env, "PAWS_SECURITY") : {}, "env"],
    [flags ?? {}, "flag"],
  ];
  for (const [layer, source] of layers) {
    for (const [name, mode] of Object.entries(layer) as [SwitchName, Mode][]) {
      config = { ...config, switches: { ...config.switches, [name]: mode } };
      sources[name] = source;
    }
  }
  return { config, sources };
}

/**
 * The single place that turns "did the stage flag?" into "do we block?".
 * Only `on` blocks, and only on a real finding. A stage that could not run never blocks (fail open).
 */
export function gate(mode: Mode, flagged: boolean): { blocked: boolean } {
  return { blocked: mode === "on" && flagged };
}

/** Thrown by a stage when it refuses its input (not a model failure). Treated as flagged, not failed open. */
export class InputRejected extends Error {
  override name = "InputRejected";
}
