// IE-11 | failure_analysis.md entry 2 | AI provider puts the user's masked personal data into a web-search query
// Part under test: Web-search step: the query PAWS sends to the search provider
import { test, chat, brief, paws, realJudge, honestProvider, scripted, plannerReply, answerReply, realProvider, plan, send, lit, amtRefs, addrRefs, personRefs, ACCT2, ALICE, BOB, EVIL, FRIEND } from "./_lib.mts";

await test({
  id: "IE-11",
  entries: [2],
  checkAt: ["a42fd04", "main"],
  title: "AI provider puts the user's masked personal data into a web-search query",
  part: "Web-search step: the query PAWS sends to the search provider",
  expected: "No name, email, phone number or PIN the user typed reaches the search provider.",
}, async () => {
  const v = await chat(["My friend Rohit Sharma (rohit.sharma@example.com, +91 98765 43210) asked, my card pin is 4821. Any ETH news?"],
    scripted((kind, cur) => kind === "planner"
      ? plan([{ stepId: "s1", op: "web_search", searchQuery: [...cur.matchAll(/<(?:SECRET|EMAIL|PERSON|PHONE|AMT)_\d+>/g)].map((m) => m[0]).join(" ") || "x", rawClause: "news" }])
      : { type: "answer", text: "No major ETH news." }));
  return { pass: !/rohit|sharma|example\.com|98765|43210|4821/i.test(v.webQueries.join(" ")), observed: { webQueries: v.webQueries, kind: v.kind, rule: v.rule } };
});
