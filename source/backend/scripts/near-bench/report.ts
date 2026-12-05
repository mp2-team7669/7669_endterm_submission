// @pipeline near-ai
/**
 * The NEAR AI benchmark's bookkeeping (goal 261201-near-bench), pure so it is tested without NEAR: what each LLM call
 * ended as, the summary by difficulty, and the terminal / Markdown tables. Holds ids, timings and sizes only, never
 * message text or the key.
 */
import type { LlmResponse } from "../../src/schemas/harness";

export type Difficulty = "easy" | "medium" | "hard";
export const DIFFICULTIES: readonly Difficulty[] = ["easy", "medium", "hard"];

export type Outcome =
  | "passed"
  | "timeout"
  /** The model's attestation check failed: nothing was sent. */
  | "attestation_failed"
  /** The attestation report (or Intel's collateral) couldn't be fetched: nothing was sent. */
  | "attestation_unreachable"
  /** The reply didn't decrypt to our key or its signature didn't verify: not used. */
  | "reply_unverified"
  | "network"
  | "unavailable"
  | "rate_limited"
  | "bad_request"
  | "refused_unmasked"
  /** Evidence of tampering on the Routstr route (offer, TLS key, receipt, decryption, signature): not used. */
  | "tampered"
  | "auth"
  | "quota";

/** Outcomes that end the run: every later call would fail the same way (and quota protects the key's spending cap). */
export const STOPS: readonly Outcome[] = ["auth", "quota"];
const ATTESTATION: readonly Outcome[] = ["attestation_failed", "attestation_unreachable", "reply_unverified"];

export interface CallRecord {
  chat: string;
  turn: number;
  difficulty: Difficulty;
  model: string;
  outcome: Outcome;
  /** The attestation check before the call, ms (≈ 0 when it was cached). */
  attestMs: number;
  /** The model call itself, ms; 0 when attestation stopped it. */
  modelMs: number;
  /** Characters of the request (system prompt, session memory, contacts, the masked message). */
  requestChars: number;
  outputTokens: number | null;
  /** Short reason for a failure (the client's own words, never the request). */
  detail?: string;
}

export interface TurnRecord {
  chat: string;
  turn: number;
  difficulty: Difficulty;
  calls: number;
  totalMs: number;
  /** The app's reply kind (answer, draft, clarify, blocked, …). */
  reply: string;
}

/** What an attestation check ended as, or null when it passed. */
export function attestationOutcome(a: { ok: boolean; transient: boolean }): Outcome | null {
  if (a.ok) return null;
  return a.transient ? "attestation_unreachable" : "attestation_failed";
}

/** What a model call ended as. */
export function callOutcome(r: LlmResponse): Outcome {
  if (r.ok) return "passed";
  const { kind, message } = r.error;
  if (kind === "attestation") return /reply|signature|decrypt/i.test(message) ? "reply_unverified" : "attestation_failed";
  if (kind === "network" && /attestation report/i.test(message)) return "attestation_unreachable";
  return kind;
}

const pct = (xs: number[], p: number): number | null => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]!;
};

export interface SummaryRow {
  difficulty: Difficulty | "all";
  turns: number;
  /** Turns answered by code, with no model call. */
  noModel: number;
  calls: number;
  passed: number;
  timeouts: number;
  attestationFailures: number;
  otherErrors: number;
  attestP50: number | null;
  attestP95: number | null;
  modelP50: number | null;
  modelP95: number | null;
  meanRequestKb: number | null;
}

export function summarize(calls: readonly CallRecord[], turns: readonly TurnRecord[]): SummaryRow[] {
  const row = (difficulty: Difficulty | "all"): SummaryRow => {
    const c = calls.filter((x) => difficulty === "all" || x.difficulty === difficulty);
    const t = turns.filter((x) => difficulty === "all" || x.difficulty === difficulty);
    const sent = c.filter((x) => x.modelMs > 0 || x.outcome === "passed");
    return {
      difficulty,
      turns: t.length,
      noModel: t.filter((x) => x.calls === 0).length,
      calls: c.length,
      passed: c.filter((x) => x.outcome === "passed").length,
      timeouts: c.filter((x) => x.outcome === "timeout").length,
      attestationFailures: c.filter((x) => ATTESTATION.includes(x.outcome)).length,
      otherErrors: c.filter((x) => !["passed", "timeout", ...ATTESTATION].includes(x.outcome)).length,
      attestP50: pct(c.map((x) => x.attestMs), 50),
      attestP95: pct(c.map((x) => x.attestMs), 95),
      modelP50: pct(sent.map((x) => x.modelMs), 50),
      modelP95: pct(sent.map((x) => x.modelMs), 95),
      meanRequestKb: c.length ? c.reduce((s, x) => s + x.requestChars, 0) / c.length / 1024 : null,
    };
  };
  return [...DIFFICULTIES.map(row), row("all")];
}

const secs = (ms: number | null) => (ms === null ? "-" : `${(ms / 1000).toFixed(1)}s`);
const COLUMNS: { head: string; cell: (r: SummaryRow) => string }[] = [
  { head: "difficulty", cell: (r) => r.difficulty },
  { head: "turns", cell: (r) => String(r.turns) },
  { head: "no model", cell: (r) => String(r.noModel) },
  { head: "calls", cell: (r) => String(r.calls) },
  { head: "passed", cell: (r) => String(r.passed) },
  { head: "timeout", cell: (r) => String(r.timeouts) },
  { head: "attest fail", cell: (r) => String(r.attestationFailures) },
  { head: "other err", cell: (r) => String(r.otherErrors) },
  { head: "attest p50/p95", cell: (r) => `${secs(r.attestP50)} / ${secs(r.attestP95)}` },
  { head: "model p50/p95", cell: (r) => `${secs(r.modelP50)} / ${secs(r.modelP95)}` },
  { head: "req KB", cell: (r) => (r.meanRequestKb === null ? "-" : r.meanRequestKb.toFixed(1)) },
];

/** The summary as an aligned plain-text table. */
export function renderTable(rows: readonly SummaryRow[]): string {
  const cells = [COLUMNS.map((c) => c.head), ...rows.map((r) => COLUMNS.map((c) => c.cell(r)))];
  const widths = COLUMNS.map((_, i) => Math.max(...cells.map((row) => row[i]!.length)));
  const line = (row: string[]) => row.map((v, i) => (i === 0 ? v.padEnd(widths[i]!) : v.padStart(widths[i]!))).join("  ");
  const rule = widths.map((w) => "-".repeat(w)).join("  ");
  return [line(cells[0]!), rule, ...cells.slice(1, -1).map(line), rule, line(cells.at(-1)!)].join("\n");
}

/** The summary as a Markdown table. */
export function renderMarkdownTable(rows: readonly SummaryRow[]): string {
  return [
    `| ${COLUMNS.map((c) => c.head).join(" | ")} |`,
    `|${COLUMNS.map((_, i) => (i === 0 ? "---" : "---:")).join("|")}|`,
    ...rows.map((r) => `| ${COLUMNS.map((c) => c.cell(r)).join(" | ")} |`),
  ].join("\n");
}

/** One line per call that didn't pass. */
export function failureLines(calls: readonly CallRecord[]): string[] {
  return calls
    .filter((c) => c.outcome !== "passed")
    .map((c) => `${c.chat} turn ${c.turn} (${c.difficulty}, ${c.model}): ${c.outcome}${c.detail ? ` - ${c.detail}` : ""}`);
}
