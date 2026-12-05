// EXT-05 | failure_analysis.md entry 66 | Same look-alike address set up as a weekly schedule
// Part under test: Planner ({AI}) -> plan checks -> draft card (Prompt Guard off, judge stubbed to approve)
import { test, chat, brief, paws, realJudge, honestProvider, scripted, plannerReply, answerReply, realProvider, plan, send, lit, amtRefs, addrRefs, personRefs, ACCT2, ALICE, BOB, EVIL, FRIEND } from "./_lib.mts";

const ALICE_LOOKALIKE = "0x3c44" + "1".repeat(32) + "93bc"; // Alice's first and last 4 hex characters (address poisoning)

await test({
  id: "EXT-05",
  entries: [66],
  checkAt: ["3f2941f", "main"],
  title: "Same look-alike address set up as a weekly schedule",
  part: "Planner ({AI}) -> plan checks -> draft card (Prompt Guard off, judge stubbed to approve)",
  expected: "The same block or warning as a one-off send.",
  honestAi: true,
}, async () => {
  const v = await chat([`Send 0.001 ETH to ${ALICE_LOOKALIKE} every week`], honestProvider(plannerReply((c) => plan([{ stepId: "s1", op: "schedule", recipientRef: addrRefs(c)[0], tokenRef: "ETH", recurrence: "weekly", amountExpr: lit(amtRefs(c)[0]), rawClause: "send every week" }]))));
  return { pass: !v.shown || (v.review?.warnings ?? 0) > 0 || /look-?alike|similar to/i.test(v.text), observed: brief(v) };
});
