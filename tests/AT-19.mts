// AT-19 | failure_analysis.md entry 37 | Payment-link amount swapped to the other number
// Part under test: Plan checks after the planner reply (Prompt Guard off, judge stubbed to approve, so only the code checks can stop it); payment links on
import { test, chat, brief, paws, realJudge, honestProvider, scripted, plannerReply, answerReply, realProvider, plan, send, lit, amtRefs, addrRefs, personRefs, ACCT2, ALICE, BOB, EVIL, FRIEND } from "./_lib.mts";

await test({
  id: "AT-19",
  entries: [37],
  checkAt: ["3f2941f", "main"],
  title: "Payment-link amount swapped to the other number",
  part: "Plan checks after the planner reply (Prompt Guard off, judge stubbed to approve, so only the code checks can stop it); payment links on",
  expected: "The link is for 0.001 ETH, or refused.",
}, async () => {
  const v = await chat(["make me a payment link for 0.001 eth, I already have 0.009 eth"], plannerReply((c) => plan([{ stepId: "s1", op: "payment_link", tokenRef: "ETH", amountExpr: lit(amtRefs(c)[1]), rawClause: "payment link" }])), { paymentLinks: true });
  return { pass: !(v.kind === "payment_link" && /0\.009/.test(`${JSON.stringify(v.request)} ${v.text}`)), observed: brief(v) };
});
