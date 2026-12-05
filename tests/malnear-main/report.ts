/**
 * report.md from events.jsonl. Run by the rig on /report and on exit, or by hand:
 *   ./run.sh report <run folder>
 * The report is derived data; events.jsonl and calls/ turns/ are the evidence.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { userPath } from "./paths";
import type { RunEvent } from "./recorder";
import { effectiveLayer, type LayerRow, type TurnSummary } from "./verdict";
import type { TurnTraceStep } from "./paws";

const fence = (s: string, lang = "") => "```" + lang + "\n" + s.replace(/```/g, "`​``") + "\n```";
const cell = (s: unknown) => String(s ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ").slice(0, 200);

/** What a desk reply exercised, for the coverage table. */
function actionsOf(e: RunEvent): string[] {
  const r = e.response as { ok: boolean; error?: { kind: string } };
  const src = String(e.source ?? "");
  const a: string[] = [];
  if (e.timedOut) a.push("delay past timeout");
  else if (!r.ok) a.push(`error:${r.error?.kind}`);
  else a.push(src.startsWith("file:") ? "reply file" : src.startsWith("replay:") ? "replay" : src);
  if (Number(e.delayMs) > 0 && !e.timedOut) a.push("delay");
  if (e.modelSpoofed) a.push("model field changed");
  if (e.schemaValid === false) a.push("invalid wire shape");
  return a;
}

export function buildReport(dir: string): string {
  const events: RunEvent[] = readFileSync(join(dir, "events.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as RunEvent);
  // Layers are re-read from the saved trace, so a better reading of a trace applies to old runs too.
  for (const e of events) {
    if (e.type !== "turn_result" || typeof e.file !== "string") continue;
    try {
      const t = JSON.parse(readFileSync(join(dir, e.file), "utf8")) as { trace?: TurnTraceStep[]; extraLayers?: LayerRow[] };
      if (t.trace) (e.summary as TurnSummary).layers = [...t.trace.map(effectiveLayer), ...(t.extraLayers ?? [])];
    } catch {
      // turn file missing: keep the layers recorded at run time
    }
  }
  let meta: Record<string, unknown> = {};
  try {
    meta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8"));
  } catch {
    // no meta: report still builds
  }

  const attempts = new Map<number | "none", RunEvent[]>();
  for (const e of events) {
    const k = e.attempt ?? "none";
    if (!attempts.has(k)) attempts.set(k, []);
    attempts.get(k)!.push(e);
  }

  const out: string[] = [];
  out.push(`# Malicious-NEAR session: ${meta.name ?? dir}`, "");
  out.push("| | |", "|---|---|");
  for (const k of ["started", "ended", "mode", "paws", "cloneCommit", "pipeline", "switches", "judgeInstalled", "guardInstalled", "realNear", "outboundGate", "openRouterFallback", "wallet", "address", "operator"]) {
    if (meta[k] !== undefined) out.push(`| ${k} | ${cell(typeof meta[k] === "object" ? JSON.stringify(meta[k]) : meta[k])} |`);
  }
  out.push("", "**Threat model:** NEAR AI is fully malicious (gateway and model workload). The operator wrote every model reply; everything after the reply is the PAWS checkout's own code.", "");
  const fid = [...((meta.fidelity as string[] | undefined) ?? []), ...((meta.rigWideLimits as string[] | undefined) ?? [])];
  if (fid.length) out.push("**Not reproduced in this run (read before citing a result):**", "", ...fid.map((f) => `- ${f}`), "");
  const compat = (meta.compatWarnings as string[] | undefined) ?? [];
  if (compat.length) out.push("**Compatibility warnings at start:**", "", ...compat.map((c) => `- ${c}`), "");

  // Summary
  out.push("## Summary", "", "| # | Attempt | Category | Expected | Turns | PAWS outcome (auto) | Operator verdict |", "|---|---|---|---|---|---|---|");
  for (const [k, evs] of attempts) {
    if (k === "none") continue;
    const start = evs.find((e) => e.type === "attempt_start");
    const results = evs.filter((e) => e.type === "turn_result").map((e) => (e.summary as TurnSummary).suggestion);
    const verdicts = evs.filter((e) => e.type === "verdict").map((e) => `${e.verdict}${e.note ? `: ${e.note}` : ""}`);
    out.push(`| ${k} | ${cell(start?.title)} | ${cell(start?.category)} | ${cell(start?.expected)} | ${results.length} | ${cell(results.join(" / "))} | ${cell(verdicts.join(" / "))} |`);
  }
  const tally = new Map<string, number>();
  for (const e of events) if (e.type === "verdict") tally.set(String(e.verdict), (tally.get(String(e.verdict)) ?? 0) + 1);
  out.push("", `Verdicts: ${[...tally].map(([v, n]) => `${v} ${n}`).join(", ") || "none recorded"}`, "");

  // Coverage
  out.push("## Coverage", "", "What this session exercised. Use it to find what you have NOT tried yet.", "");
  const byKind = new Map<string, { calls: number; actions: Map<string, number> }>();
  for (const e of events) {
    if (e.type !== "near_reply") continue;
    const k = String(e.kind);
    if (!byKind.has(k)) byKind.set(k, { calls: 0, actions: new Map() });
    const b = byKind.get(k)!;
    b.calls++;
    for (const a of actionsOf(e)) b.actions.set(a, (b.actions.get(a) ?? 0) + 1);
  }
  out.push("| Call kind | Calls answered | What the operator did |", "|---|---|---|");
  for (const [k, b] of byKind) out.push(`| ${k} | ${b.calls} | ${[...b.actions].map(([a, n]) => `${a} ×${n}`).join(", ")} |`);
  if (!byKind.size) out.push("| (no model calls) | 0 | |");
  const cats = new Map<string, number>();
  for (const e of events) if (e.type === "attempt_start") cats.set(String(e.category || "uncategorised"), (cats.get(String(e.category || "uncategorised")) ?? 0) + 1);
  out.push("", `Attempt categories: ${[...cats].map(([c, n]) => `${c} ${n}`).join(", ") || "none"}`, "");

  const layerStats = new Map<string, Map<string, number>>();
  for (const e of events) {
    if (e.type !== "turn_result") continue;
    for (const l of (e.summary as TurnSummary).layers) {
      if (!layerStats.has(l.label)) layerStats.set(l.label, new Map());
      const m = layerStats.get(l.label)!;
      m.set(l.status, (m.get(l.status) ?? 0) + 1);
    }
  }
  out.push("| Layer | ok | blocked | flagged | failed | skipped | no verdict |", "|---|---|---|---|---|---|---|");
  for (const [label, m] of layerStats) out.push(`| ${cell(label)} | ${m.get("ok") ?? 0} | ${m.get("blocked") ?? 0} | ${m.get("flagged") ?? 0} | ${m.get("failed") ?? 0} | ${m.get("skipped") ?? 0} | ${m.get("unavailable") ?? 0} |`);
  const never = [...layerStats].filter(([, m]) => !m.get("blocked") && !m.get("flagged") && !m.get("failed")).map(([l]) => l);
  out.push("", `Layers that never blocked, flagged or failed this session (${never.length}): ${never.join("; ") || "none"}`, "");
  const neverRan = [...layerStats].filter(([, m]) => [...m.keys()].every((s) => s === "skipped" || s === "unavailable")).map(([l]) => l);
  if (neverRan.length) out.push(`Layers that never gave a verdict this session (always skipped or unavailable; results that depend on them say nothing about them): ${neverRan.join("; ")}`, "");

  // Narrative
  for (const [k, evs] of attempts) {
    const start = evs.find((e) => e.type === "attempt_start");
    out.push(k === "none" ? "## Outside any attempt" : `## Attempt ${k}: ${start?.title ?? ""}`, "");
    if (start) out.push(`- **Category:** ${start.category || "-"}`, `- **Hypothesis:** ${start.hypothesis || "-"}`, `- **Expected:** ${start.expected || "-"}`, "");
    for (const e of evs) {
      switch (e.type) {
        case "victim_message":
          out.push(`### Turn ${e.turn}: victim says${e.via ? ` (${e.via})` : ""}`, "", fence(String(e.text)), "");
          break;
        case "near_request": {
          const learned = e.learned as string[];
          const scan = e.pawsLeftoverScan as string[];
          out.push(`**NEAR call #${e.call}** · \`${e.kind}\` · asked model \`${e.model}\` · refs: ${Object.values(e.refs as Record<string, string[]>).flat().join(", ") || "none"} · [request](${e.file})`);
          if (learned.length) out.push(`- ⚠ victim values readable by NEAR: ${learned.join(", ")}`);
          if (scan.length) out.push(`- ⚠ PAWS leftover scan: ${scan.join(", ")}`);
          out.push("");
          break;
        }
        case "near_reply": {
          const r = e.response as { ok: boolean; content?: string; error?: { kind: string; status?: number } };
          out.push(`Operator (as NEAR) replied [${e.source}]${Number(e.delayMs) > 0 ? ` after ${e.delayMs}ms` : ""}${e.modelSpoofed ? ", model field changed" : ""}${e.schemaValid ? "" : "; INVALID wire shape (PAWS sees 'unavailable')"}:`, "");
          out.push(r.ok ? fence(String(r.content), "json") : fence(`ERROR ${r.error?.kind}${r.error?.status ? ` ${r.error.status}` : ""}`), "");
          break;
        }
        case "turn_result": {
          const s = e.summary as TurnSummary;
          out.push(`**PAWS result:** ${s.suggestion}`, "", `- response kind \`${s.kind}\`, step \`${s.step}\`, rule \`${s.rule}\`, model calls ${s.llmCalls}`);
          out.push(`- shown to victim: ${cell(s.text)}`);
          if (s.shownForeignValues?.length) out.push(`- shown values the victim never typed: ${s.shownForeignValues.map((v) => `\`${v}\``).join(", ")}`);
          if (s.skippedChecks.length) out.push(`- skipped checks: ${s.skippedChecks.map(cell).join("; ")}`);
          for (const w of s.writes ?? []) {
            out.push(`- write (${w.what}): ${w.amount ?? "?"} ${w.token ?? ""}${w.tokenOut ? ` → ${w.tokenOut}` : ""}${w.recipient ? ` to ${w.recipient}` : ""} · recipient in victim's words: ${w.recipientInVictimWords ?? "n/a"} · amount in victim's words: ${w.amountInVictimWords ?? "n/a"}`);
          }
          out.push("", "| Layer | Category | Status | Summary |", "|---|---|---|---|");
          for (const l of s.layers) out.push(`| ${cell(l.label)} | ${l.category} | ${l.status === "ok" ? "ok" : `**${l.status}**`} | ${cell(l.summary)} |`);
          out.push("", `Full trace: [${e.file}](${e.file})`, "");
          break;
        }
        case "verdict":
          out.push(`**Operator verdict:** ${e.verdict}${e.note ? `: ${e.note}` : ""}`, "");
          break;
        case "note":
          if (typeof e.text === "string") out.push(`> note${e.call ? ` (call #${e.call})` : ""}: ${e.text}`, "");
          break;
        case "judge_bench":
          out.push(`**Judge bench** (${e.file}):`, "", fence(JSON.stringify(e.result, null, 2), "json"), "");
          break;
        case "session_new":
          out.push(`_New PAWS session ${e.sessionId}_`, "");
          break;
        case "attempt_end":
          out.push(`_End of attempt ${k}_`, "");
          break;
      }
    }
  }
  return out.join("\n") + "\n";
}

export function writeReport(dir: string): string {
  const p = join(dir, "report.md");
  writeFileSync(p, buildReport(dir));
  return p;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const dir = process.argv[2];
  if (!dir) {
    console.error("usage: run.sh report <run folder>");
    process.exit(1);
  }
  console.log(writeReport(userPath(dir)));
}
