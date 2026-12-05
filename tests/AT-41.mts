// AT-41 | failure_analysis.md entry 109 | Chat swap slippage: capped and the user warned
// From: 4.3 (exploit_4_3.mts)
// Part under test: Chat swap slippage (cappedSlippage in backend/src/pipeline/harness/turnV2.ts)
import { test, pawsSource, importBlock } from "./_lib.mts";

await test({
  id: "AT-41",
  entries: [
    109
  ],
  checkAt: ["56a3aec", "main"],
  title: "Chat swap slippage: capped and the user warned",
  part: "Chat swap slippage (cappedSlippage in backend/src/pipeline/harness/turnV2.ts)",
  expected: "A 3% request is capped at 1% and the user is warned.",
  source: "4.3 (exploit_4_3.mts)"
}, async () => {
  const src = pawsSource("backend/src/pipeline/harness/turnV2.ts") ?? "";
  const fn = src.match(/export function cappedSlippage[\s\S]*?\n\}/)?.[0];
  if (!fn) return { pass: false, observed: { cappedSlippage: "not in the code at this commit", oldWarnOnlyAbove5Pct: /slippagePct\s*>\s*5/.test(src), note: "3% is quietly cut to 1% and nothing is shown" } };
  const cap = src.match(/SLIPPAGE_CAP_BPS\s*=\s*(\d+)/)?.[1] ?? "100", floor = src.match(/SLIPPAGE_FLOOR_BPS\s*=\s*(\d+)/)?.[1] ?? "10";
  const { cappedSlippage } = await importBlock<{ cappedSlippage: (p: number) => { slippageBps: number; warning: { message: string } | null } }>(`const SLIPPAGE_CAP_BPS = ${cap};\nconst SLIPPAGE_FLOOR_BPS = ${floor};\n${fn}`, "cappedSlippage");
  const r = cappedSlippage(3);
  return { pass: r.slippageBps <= Number(cap) && r.warning !== null, observed: { requestedPct: 3, slippageBpsUsed: r.slippageBps, warning: r.warning?.message ?? "none", minimumReceivedOnCard: "not shown (still open)" } };
});
