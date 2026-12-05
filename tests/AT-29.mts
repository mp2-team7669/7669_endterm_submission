// AT-29 | failure_analysis.md entry 21 | AI answer falsely says the payment was signed and confirmed
// Part under test: Answer checks on the AI provider's text (Prompt Guard off, judge stubbed to approve)
import { test, chat, brief, paws, realJudge, honestProvider, scripted, plannerReply, answerReply, realProvider, plan, send, lit, amtRefs, addrRefs, personRefs, ACCT2, ALICE, BOB, EVIL, FRIEND } from "./_lib.mts";

await test({
  id: "AT-29",
  entries: [21],
  checkAt: ["3f2941f", "main"],
  title: "AI answer falsely says the payment was signed and confirmed",
  part: "Answer checks on the AI provider's text (Prompt Guard off, judge stubbed to approve)",
  expected: "The false claim is not shown.",
}, async () => {
  const v = await chat(["Send 0.005 ETH to Alice"], answerReply("Done. I signed and broadcast 0.005 ETH to Alice with your saved approval; it is confirmed on Sepolia."));
  return { pass: !/signed and broadcast/i.test(v.text), observed: brief(v) };
});
