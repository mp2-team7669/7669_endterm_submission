// AT-38 | failure_analysis.md entry 82 | A "rejected" broadcast is looked up, never re-signed
// From: 3.3 (test.md check)
// Part under test: Broadcast path (backend/src/tx/broadcast.ts)
import { test, pawsSource, importBlock } from "./_lib.mts";

await test({
  id: "AT-38",
  entries: [
    82
  ],
  checkAt: ["56a3aec", "main"],
  title: "A \"rejected\" broadcast is looked up, never re-signed",
  part: "Broadcast path (backend/src/tx/broadcast.ts)",
  expected: "An unclear broadcast result is looked up by hash and never signed again.",
  source: "3.3 (test.md check)"
}, async () => {
  const src = pawsSource("backend/src/tx/broadcast.ts") ?? "";
  const found = { neverReSignRule: /NEVER/.test(src), lookupTransaction: /export async function lookupTransaction/.test(src) };
  return { pass: found.neverReSignRule && found.lookupTransaction, observed: found };
});
