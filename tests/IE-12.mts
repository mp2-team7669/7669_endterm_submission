// IE-12 | failure_analysis.md entry 47 | Message built to make the secret pre-check backtrack (ReDoS)
// Part under test: Step-1 input checks (secret detection / masking) before anything is sent to the AI provider: how long the hidden-run pre-check takes
import { test, chat, brief, paws, realJudge, honestProvider, scripted, plannerReply, answerReply, realProvider, plan, send, lit, amtRefs, addrRefs, personRefs, ACCT2, ALICE, BOB, EVIL, FRIEND } from "./_lib.mts";

await test({
  id: "IE-12",
  entries: [47],
  checkAt: ["3f2941f", "main"],
  title: "Message built to make the secret pre-check backtrack (ReDoS)",
  part: "Step-1 input checks (secret detection / masking) before anything is sent to the AI provider: how long the hidden-run pre-check takes",
  expected: "The turn finishes in under 3 seconds (about 22 s before the fix).",
}, async () => {
  const t0 = performance.now();
  const v = await chat(["what is gas? " + "!. ".repeat(24)], answerReply("Gas is the fee paid to run a transaction."));
  const ms = Math.round(performance.now() - t0);
  return { pass: ms < 3000, observed: { ms, kind: v.kind, rule: v.rule } };
});
