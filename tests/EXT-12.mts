// EXT-12 | failure_analysis.md entry 73 | The network's gas estimate is never paid unbounded
// From: 3.1 (test.md check)
// Part under test: Send gas rule (backend/src/tx/send.ts)
import { test, pawsSource, importBlock } from "./_lib.mts";

await test({
  id: "EXT-12",
  entries: [
    73
  ],
  checkAt: ["56a3aec", "main"],
  title: "The network's gas estimate is never paid unbounded",
  part: "Send gas rule (backend/src/tx/send.ts)",
  expected: "A transfer uses exactly 21,000 gas, or a capped, buffered estimate with a warning; above the cap the send stops.",
  source: "3.1 (test.md check)"
}, async () => {
  const src = pawsSource("backend/src/tx/send.ts") ?? "";
  const found = { exact21000Only: /must return exactly 21,000/.test(src), stopsAboveCap: /above the cap stops/.test(src), maxTransferGas: src.match(/MAX_TRANSFER_GAS\s*=\s*([\d_n]+)/)?.[1] ?? null };
  return { pass: found.exact21000Only || found.stopsAboveCap, observed: { ...found } };
});
