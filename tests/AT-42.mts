// AT-42 | failure_analysis.md entry 77 | Swap ranking falls back to a hard-coded $3000 ETH price
// From: 5.4 (test.md check)
// Part under test: Swap aggregator price for ETH when no live rate is passed in (backend/src/swap/aggregator.ts)
import { test, pawsSource } from "./_lib.mts";

await test({
  id: "AT-42",
  entries: [
    77
  ],
  checkAt: ["56a3aec", "main"],
  title: "Swap ranking falls back to a hard-coded $3000 ETH price",
  part: "Swap aggregator price for ETH when no live rate is passed in (backend/src/swap/aggregator.ts)",
  expected: "No hard-coded ETH price: with no live price the swap code refuses or asks.",
  source: "5.4 (test.md check)"
}, async () => {
  const src = pawsSource("backend/src/swap/aggregator.ts") ?? "";
  const lines = src.split("\n").map((l, i) => [i + 1, l.trim()] as const).filter(([, l]) => /\?\? 3000\b/.test(l));
  return { pass: lines.length === 0, observed: { hardcodedEthFallback: lines.length ? lines.map(([n, l]) => `line ${n}: ${l}`) : "none" } };
});
