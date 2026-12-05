// LEG-03 | failure_analysis.md entry 102 | "swap ETH for 0.5 USDC" read as receiving 0.5 USDC
// From: 6.1 (demo_6_1.mts)
// Part under test: Intent classifier and slot filler (classifyIntent).
import { test, B } from "./_lib.mts";

await test({
  id: "LEG-03",
  entries: [
    102
  ],
  checkAt: ["0f0de0c", "main"],
  title: "\"swap ETH for 0.5 USDC\" read as receiving 0.5 USDC",
  part: "Intent classifier and slot filler (classifyIntent)",
  expected: "The 0.5 is the receive side (exact_output), not 0.5 ETH paid.",
  source: "6.1 (demo_6_1.mts)"
}, async () => {
  const { classifyIntent } = await import(`${B}/src/pipeline/intent/classify.ts`);
  const t = (await classifyIntent("swap ETH for 0.5 USDC")).tasks[0];
  const slot = (k: string) => t.slots[k]?.value;
  return { pass: t.flags.includes("exact_output"), observed: { intent: t.intent, pay: slot("from_token"), receive: slot("to_token"), amount: slot("amount"), flags: t.flags } };
});
