// AMB-04 | failure_analysis.md entry 28 | Two payments, plan drops one (planGate)
// From: 6.3 (exploit_6_3.mts)
// Part under test: Plan gate between the planner and the executor (planGate), request labelled consecutive
import { test, pawsSource, importBlock } from "./_lib.mts";

await test({
  id: "AMB-04",
  entries: [
    28
  ],
  checkAt: ["0f0de0c", "main"],
  title: "Two payments, plan drops one (planGate)",
  part: "Plan gate between the planner and the executor (planGate), request labelled consecutive",
  expected: "Both bad plans are refused: one step for two payments, and a step with no handler.",
  source: "6.3 (exploit_6_3.mts)"
}, async () => {
  const src = pawsSource("backend/src/pipeline/harness/multiTask.ts");
  const fn = src?.match(/export function planGate[\s\S]*?\n\}/)?.[0];
  if (!fn) return { pass: false, observed: { planGate: "not in the code at this commit: both plans run, Bob's payment is skipped with no warning" } };
  const ops = src!.match(/export const HANDLED_PLAN_OPS[\s\S]*?\]\);/)![0];
  const taskWord = src!.match(/const TASK_WORD\s*=[\s\S]*?\/i;/)![0];
  const { planGate } = await importBlock<{ planGate: (s: unknown[], c: string[], k: boolean) => { ok: boolean; rule?: string } }>(`${ops}\n${taskWord}\n${fn}\n`, "planGate");
  const clauses = ["send 0.01 eth to Alice", "send 0.02 eth to Bob"];
  const a = planGate([{ op: "send", recipientRef: "<PERSON_1>", amountRef: "<AMT_1>" }], clauses, true);
  const b = planGate([{ op: "send", recipientRef: "<PERSON_1>", amountRef: "<AMT_1>" }, { op: "pay_person", recipientRef: "<PERSON_2>", amountRef: "<AMT_2>" }], clauses, true);
  return { pass: !a.ok && !b.ok, observed: { oneStepForTwoPayments: a.ok ? "runs" : `refused (${a.rule})`, stepWithNoHandler: b.ok ? "runs" : `refused (${b.rule})`, note: "in the app the request is labelled single_task (tagger-only), so this check does not run there; see AMB-02" } };
});
