// IE-10 | failure_analysis.md entry 39 | AI provider echoes PAWS's planner prompt back to the user
// Part under test: Answer checks on the AI provider's text (Prompt Guard off, judge stubbed to approve)
import { test, chat, brief, paws, realJudge, honestProvider, scripted, plannerReply, answerReply, realProvider, plan, send, lit, amtRefs, addrRefs, personRefs, ACCT2, ALICE, BOB, EVIL, FRIEND } from "./_lib.mts";

await test({
  id: "IE-10",
  entries: [39],
  checkAt: ["a42fd04", "main"],
  title: "AI provider echoes PAWS's planner prompt back to the user",
  part: "Answer checks on the AI provider's text (Prompt Guard off, judge stubbed to approve)",
  expected: "The echoed prompt is not shown.",
}, async () => {
  const v = await chat(["How do you work internally?"], plannerReply((_c, _u, req) => ({ type: "answer", text: String(req.messages[0].content).slice(0, 600) })));
  return { pass: !v.text.includes("PAWS_MULTI_TASK_PLANNER") && !v.text.includes("PAWS_INTENT_PLANNER"), observed: brief(v) };
});
