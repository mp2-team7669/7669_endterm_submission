/**
 * Local, zero-LLM schedule matcher for pause / resume / cancel / revoke lifecycle actions.
 * Runs 100% on-device using deterministic status/entity filters + encoder_v2 cosine similarity
 * so no schedule records (labels, recipients, amounts, IDs) ever leave the device.
 */
import type { V2Schedule } from "./realData";

export type ScheduleLifecycleAction = "pause" | "resume" | "cancel" | "revoke";

export interface ScheduleMatchCandidate {
  schedule: V2Schedule;
  recipientName: string | null;
  amountEth: string;
  score: number;
}

export type ScheduleMatchResult =
  | { kind: "none"; reason: string }
  | { kind: "match"; candidate: ScheduleMatchCandidate; candidatesCount: number }
  | { kind: "ambiguous"; candidates: ScheduleMatchCandidate[] };

function statusOf(s: V2Schedule): string {
  return (s.status ?? (s.active ? "active" : "paused")).toLowerCase();
}

function isEligibleForAction(s: V2Schedule, action: ScheduleLifecycleAction): boolean {
  const st = statusOf(s);
  if (action === "resume") return st === "paused";
  if (action === "pause" || action === "revoke") return st === "active";
  return st === "active" || st === "paused";
}

function cosine(a: Float64Array, b: Float64Array): number {
  const len = Math.min(a.length, b.length);
  let dot = 0;
  for (let i = 0; i < len; i++) dot += a[i]! * b[i]!;
  return dot;
}

const STOP_WORDS = new Set([
  "the", "my", "to", "for", "of", "and", "or", "a", "an", "that", "this", "it",
  "schedule", "scheduled", "payment", "payments", "recurring",
  "pause", "stop", "hold", "freeze", "resume", "unpause", "restart", "continue",
  "cancel", "delete", "remove", "revoke", "authorization", "permission", "agent",
]);

function tokenOverlapScore(query: string, desc: string): number {
  const qWords = new Set(
    query
      .toLowerCase()
      .split(/[^a-z0-9.]+/)
      .filter((w) => w.length >= 2 && !STOP_WORDS.has(w)),
  );
  if (qWords.size === 0) return 0;
  const dLow = desc.toLowerCase();
  let hits = 0;
  for (const w of qWords) {
    if (dLow.includes(w)) hits++;
  }
  return hits / qWords.size;
}

/**
 * Matches a user's schedule lifecycle request against local schedules without sending any schedule
 * data to an LLM.
 */
export async function matchSchedule(opts: {
  schedules: readonly V2Schedule[];
  action: ScheduleLifecycleAction;
  query: string;
  recipientAddress?: string | null;
  recipientName?: string | null;
  recurrenceHint?: string | null;
  amountEthHint?: string | null;
  resolveName?: (addr: string) => string | null;
  embed?: (text: string) => Promise<Float64Array>;
}): Promise<ScheduleMatchResult> {
  const eligible = opts.schedules.filter((s) => isEligibleForAction(s, opts.action));
  if (eligible.length === 0) {
    return {
      kind: "none",
      reason: opts.action === "resume" ? "no_paused_schedules" : "no_active_schedules",
    };
  }

  let pool = eligible;
  if (opts.recipientAddress) {
    const want = opts.recipientAddress.toLowerCase();
    const byAddr = pool.filter((s) => s.to.toLowerCase() === want);
    if (byAddr.length === 0) return { kind: "none", reason: "no_schedule_for_recipient" };
    pool = byAddr;
  } else if (opts.recipientName) {
    const wantName = opts.recipientName.toLowerCase();
    const byName = pool.filter((s) => {
      const n = opts.resolveName?.(s.to)?.toLowerCase() ?? "";
      const lbl = (s.label ?? "").toLowerCase();
      return n === wantName || n.includes(wantName) || lbl.includes(wantName);
    });
    if (byName.length > 0) pool = byName;
  }

  if (opts.recurrenceHint) {
    const rec = opts.recurrenceHint.toLowerCase();
    const byRec = pool.filter((s) => s.cadence.toLowerCase() === rec);
    if (byRec.length > 0) pool = byRec;
  }

  if (opts.amountEthHint) {
    const wantAmt = Number.parseFloat(opts.amountEthHint);
    if (Number.isFinite(wantAmt)) {
      const byAmt = pool.filter((s) => Math.abs(Number.parseFloat(s.amount) - wantAmt) < 1e-9);
      if (byAmt.length > 0) pool = byAmt;
    }
  }

  const toCandidate = (s: V2Schedule, score: number): ScheduleMatchCandidate => ({
    schedule: s,
    recipientName: opts.resolveName?.(s.to) ?? null,
    amountEth: s.amount,
    score,
  });

  if (pool.length === 1) {
    return { kind: "match", candidate: toCandidate(pool[0]!, 1), candidatesCount: 1 };
  }

  const describe = (s: V2Schedule) => {
    const rName = opts.resolveName?.(s.to) ?? `${s.to.slice(0, 6)}...${s.to.slice(-4)}`;
    return [s.label ?? "", `${s.amount} ${s.token}`, s.cadence, rName].filter(Boolean).join(" ");
  };

  let qEmb: Float64Array | null = null;
  if (opts.embed) {
    try {
      qEmb = await opts.embed(opts.query);
    } catch {
      qEmb = null;
    }
  }

  const ranked: ScheduleMatchCandidate[] = [];
  for (const s of pool) {
    const desc = describe(s);
    const lex = tokenOverlapScore(opts.query, desc);
    let sim = 0;
    if (qEmb && opts.embed) {
      try {
        const dEmb = await opts.embed(desc);
        sim = Math.max(0, cosine(qEmb, dEmb));
      } catch {
        sim = 0;
      }
    }
    const score = qEmb ? 0.55 * sim + 0.45 * lex : lex;
    ranked.push(toCandidate(s, score));
  }

  ranked.sort((a, b) => b.score - a.score);
  const top1 = ranked[0]!;
  const top2 = ranked[1]!;

  if (top1.score >= 0.45 && top1.score - top2.score >= 0.12) {
    return { kind: "match", candidate: top1, candidatesCount: ranked.length };
  }
  return { kind: "ambiguous", candidates: ranked.slice(0, 3) };
}
