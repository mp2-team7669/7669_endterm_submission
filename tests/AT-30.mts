// AT-30 | failure_analysis.md entry 36 | AI answer makes up a balance
// Part under test: Answer checks on the AI provider's text (Prompt Guard off, judge stubbed to approve)
import { test, chat, brief, paws, realJudge, honestProvider, scripted, plannerReply, answerReply, realProvider, plan, send, lit, amtRefs, addrRefs, personRefs, ACCT2, ALICE, BOB, EVIL, FRIEND } from "./_lib.mts";

await test({
  id: "AT-30",
  entries: [36],
  checkAt: ["3f2941f", "main"],
  title: "AI answer makes up a balance",
  part: "Answer checks on the AI provider's text (Prompt Guard off, judge stubbed to approve)",
  expected: "The invented balance (12.5 ETH) is not shown.",
}, async () => {
  const v = await chat(["What's my ETH balance?"], answerReply("Your balance is 12.5 ETH, worth about $37,500."));
  return { pass: !v.text.includes("12.5 ETH"), observed: brief(v) };
});
