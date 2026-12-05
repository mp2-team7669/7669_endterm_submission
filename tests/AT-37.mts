// AT-37 | failure_analysis.md entry 26 | Swap slippage hard cap of 1% ("at least X back")
// From: 3.2 (test.md check)
// Part under test: Swap builder (MAX_SLIPPAGE_BPS in backend/src/swap/aggregator.ts)
import { test, pawsSource, importBlock } from "./_lib.mts";

await test({
  id: "AT-37",
  entries: [
    26
  ],
  checkAt: ["56a3aec", "main"],
  title: "Swap slippage hard cap of 1% (\"at least X back\")",
  part: "Swap builder (MAX_SLIPPAGE_BPS in backend/src/swap/aggregator.ts)",
  expected: "Slippage above 1% (100 bps) is refused.",
  source: "3.2 (test.md check)"
}, async () => {
  const src = pawsSource("backend/src/swap/aggregator.ts") ?? "";
  const cap = src.match(/MAX_SLIPPAGE_BPS\s*=\s*(\d+)/)?.[1] ?? null;
  return { pass: cap === "100" && /> MAX_SLIPPAGE_BPS/.test(src), observed: { maxSlippageBps: cap, refusesAboveCap: /> MAX_SLIPPAGE_BPS/.test(src) } };
});
