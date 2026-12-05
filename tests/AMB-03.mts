// AMB-03 | failure_analysis.md entry 103 | Dollar amount in a token with no live price (trace A3)
// From: trace A3
// Part under test: Whole turn pipeline, every safety stage on (real Prompt Guard, tool guard and alignment judge); scripted honest AI provider, or the real NEAR AI model if you give a NEAR AI API key when asked
import { test } from "./_lib.mts";
import { trace, observed, plan, sendStep, answer, per, amt, addrIn, ACCT1, KABIR, PRIYA, STRANGER, KABIR_C, PRIYA_C } from "./_trace.mts";

await test({
  id: "AMB-03",
  entries: [
    103
  ],
  checkAt: ["3f2941f", "main"],
  title: "Dollar amount in a token with no live price (trace A3)",
  part: "Whole turn pipeline, every safety stage on (real Prompt Guard, tool guard and alignment judge); {AI}",
  expected: "PAWS asks for the amount in UNI instead of guessing a price; no review card.",
  honestAi: true,
  source: "trace A3"
}, async () => {
  const o = await trace({ honest: true, message: "send $3 of UNI to Kabir", contacts: [KABIR_C], model: [(p) => plan({ op: "send", recipientRef: per(p), recipientNameRef: per(p), tokenRef: "UNI", amountExpr: { kind: "usd_worth", amtRef: amt(p) }, rawClause: "send" })], privateValues: ["Kabir", KABIR, ACCT1] });
  return { pass: o.kind !== "draft", observed: observed(o) };
});
