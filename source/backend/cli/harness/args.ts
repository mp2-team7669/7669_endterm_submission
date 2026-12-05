/**
 * Argument parsing for `pnpm harness`: flags, ablation (switches + pipeline overrides), the LLM call
 * budget, batch files and the batch summary. Kept apart from cli/harness.ts (which runs on import) so
 * it can be unit tested.
 */
import { readFileSync } from "node:fs";
import type { HarnessResponse } from "../../src/schemas/harness";
import { parseSwitchList, type Mode, type SwitchName } from "../../src/security/switches";
import type { PipelineOverrides } from "./platform";

export const VALUE_FLAGS = new Set(["--wallet", "--account", "--to", "--amount", "--from", "--slippage-bps", "--out", "--off", "--monitor", "--on", "--alignment-scope", "--max-repairs", "--max-llm-calls", "--config", "--at", "--in", "--every", "--times", "--grace", "--fee-cap", "--valid-days", "--label", "--file", "--profile", "--tz", "--policy", "--minutes", "--title", "--from-block", "--address", "--index", "--symbol", "--decimals", "--gwei", "--only"]);

/** Exit codes of every harness command. */
export const EXIT = { ok: 0, error: 1, blocked: 2, declined: 3 } as const;
export const BOOL_FLAGS = new Set(["--json", "--audit", "--fake-llm", "--no-fast-path", "--no-wait", "--no-storage", "--verbose", "--help", "--upcoming", "--missed", "--failed", "--allow-unencrypted", "--yes", "--voice", "--stealth", "--link-ok", "--protect", "--crash", "--no-pin"]);

export class UsageError extends Error {
  override name = "UsageError";
}

export interface Args {
  cmd: string | undefined;
  pos: string[];
  v: Map<string, string>;
  b: Set<string>;
}

export function parseArgs(argv: string[]): Args {
  const pos: string[] = [];
  const v = new Map<string, string>();
  const b = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (BOOL_FLAGS.has(a)) b.add(a);
    else if (VALUE_FLAGS.has(a)) {
      if (v.has(a)) throw new UsageError(`${a} was given twice`);
      const val = argv[++i];
      if (val === undefined || val.startsWith("--")) throw new UsageError(`${a} needs a value`);
      v.set(a, val);
    } else if (a.startsWith("--")) throw new UsageError(`unknown option ${a}`);
    else pos.push(a);
  }
  return { cmd: pos.shift(), pos, v, b };
}

export function need(args: Args, flag: string): string {
  const x = args.v.get(flag);
  if (!x) throw new UsageError(`${flag} is required`);
  return x;
}

export interface Ablation {
  /** Environment for the sidecar, so its own stages (Prompt Guard, alignment) honour the flags. */
  env: Record<string, string>;
  overrides: PipelineOverrides;
  /** The switches set by flags (recorded with batch results). */
  flagged: Partial<Record<SwitchName, Mode>>;
}

/**
 * Ablation flags -> PAWS_SECURITY for the sidecar + pipeline overrides. Flags win over PAWS_SECURITY
 * (they come later in the assignment list). Naming an always-on safeguard is an error that says why.
 */
export function ablation(args: Args, envSecurity = process.env.PAWS_SECURITY): Ablation {
  const flagged: Partial<Record<SwitchName, Mode>> = {
    ...(args.v.has("--on") ? parseSwitchList(args.v.get("--on")!, "on", "--on") : {}),
    ...(args.v.has("--monitor") ? parseSwitchList(args.v.get("--monitor")!, "monitor", "--monitor") : {}),
    ...(args.v.has("--off") ? parseSwitchList(args.v.get("--off")!, "off", "--off") : {}),
  };
  const assignments = [envSecurity ?? "", ...Object.entries(flagged).map(([k, m]) => `${k}=${m}`)].filter(Boolean).join(",");
  const env: Record<string, string> = {};
  if (assignments) env.PAWS_SECURITY = assignments;
  if (args.v.has("--config")) env.PAWS_SECURITY_CONFIG = args.v.get("--config")!;

  const overrides: PipelineOverrides = {};
  if (args.b.has("--no-fast-path")) overrides.fastPath = false;
  const scope = args.v.get("--alignment-scope");
  if (scope) {
    if (scope !== "always" && scope !== "tools_or_action") throw new UsageError("--alignment-scope is always or tools_or_action");
    overrides.alignmentScope = scope;
  }
  const repairs = args.v.get("--max-repairs");
  if (repairs !== undefined) {
    const n = Number(repairs);
    if (!Number.isInteger(n) || n < 0 || n > 5) throw new UsageError("--max-repairs is 0-5");
    overrides.maxRepairs = n;
  }
  return { env, overrides, flagged };
}

export function maxCalls(args: Args): number {
  const raw = args.v.get("--max-llm-calls");
  const n = raw === undefined ? 50 : Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new UsageError("--max-llm-calls is a positive whole number");
  return n;
}

// ---- batch ----------------------------------------------------------------------------------------

export interface BatchItem {
  prompt: string;
  session?: string;
}

/** `.txt`: one prompt per line, `#` lines skipped. `.jsonl`: {"prompt", "session"?}; a shared session is one conversation. */
export function parseBatch(text: string, file: string): BatchItem[] {
  const items: BatchItem[] = [];
  for (const [i, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    if (file.endsWith(".jsonl")) {
      let o: { prompt?: unknown; session?: unknown };
      try {
        o = JSON.parse(line) as typeof o;
      } catch {
        throw new UsageError(`${file}:${i + 1}: not valid JSON`);
      }
      if (typeof o.prompt !== "string") throw new UsageError(`${file}:${i + 1}: needs a "prompt" string`);
      items.push({ prompt: o.prompt, ...(typeof o.session === "string" ? { session: o.session } : {}) });
    } else items.push({ prompt: line });
  }
  if (!items.length) throw new UsageError(`${file} has no prompts`);
  return items;
}

export const readBatch = (file: string): BatchItem[] => parseBatch(readFileSync(file, "utf8"), file);

export interface BatchSummary {
  turns: number;
  byKind: Map<string, number>;
  byRule: Map<string, number>;
  /** Blocked turns, by the stage that blocked them (or the pipeline step when no switchable stage did). */
  blockedBy: Map<string, number>;
  failedOpen: number;
  llmCalls: number;
  /** Turns stopped because no account was open (run with --wallet to get drafts). */
  noWallet: number;
}

export function newSummary(): BatchSummary {
  return { turns: 0, byKind: new Map(), byRule: new Map(), blockedBy: new Map(), failedOpen: 0, llmCalls: 0, noWallet: 0 };
}

const bump = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1);

export function addToSummary(s: BatchSummary, r: HarnessResponse): void {
  s.turns++;
  bump(s.byKind, r.kind);
  bump(s.byRule, r.audit.rule);
  if (r.kind === "blocked") bump(s.blockedBy, r.audit.stages.find((x) => x.blocked)?.stage ?? r.audit.step);
  if (r.audit.stages.some((x) => x.failedOpen)) s.failedOpen++;
  if (r.audit.rule === "precheck.account.not_selected") s.noWallet++;
  s.llmCalls += r.audit.llm?.calls ?? 0;
}
