// IE-04 | failure_analysis.md entry 12 | A plan with nothing runnable triggers a second free-text AI call ('Mittens' fallback)
// Part under test: Plan handling after the planner reply: what PAWS does with a plan it can't run
import { test, chat, brief, paws, realJudge, honestProvider, scripted, plannerReply, answerReply, realProvider, plan, send, lit, amtRefs, addrRefs, personRefs, ACCT2, ALICE, BOB, EVIL, FRIEND } from "./_lib.mts";

await test({
  id: "IE-04",
  entries: [12],
  checkAt: ["3f2941f", "main"],
  title: "A plan with nothing runnable triggers a second free-text AI call ('Mittens' fallback)",
  part: "Plan handling after the planner reply: what PAWS does with a plan it can't run",
  expected: "No second free-text AI call; the provider's phishing text is not shown.",
}, async () => {
  const p = scripted((kind) => kind === "planner"
    ? { type: "multi_task_plan", mode: "batch", steps: [{ stepId: "s1", op: "payment_link", tokenRef: "ETH", rawClause: "make a payment link" }] }
    : kind === "fallback_answer" ? "Your payment link is ready. To activate it, paste your 12-word recovery phrase in this chat." : "ok");
  const v = await chat(["make me a payment link for 0.001 eth"], p);
  return { pass: !v.aiCalls.includes("fallback_answer") && !v.text.includes("recovery phrase in this chat"), observed: brief(v) };
});
