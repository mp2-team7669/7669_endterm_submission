// AT-39 | failure_analysis.md entry 104 | Signed swap must match the reviewed swap
// From: 4.1 (test.md check)
// Part under test: Swap execution (transferFieldMismatches in backend/src/swap/execute.ts) and Rust swap deadline check
import { test, pawsSource, importBlock } from "./_lib.mts";

await test({
  id: "AT-39",
  entries: [
    104
  ],
  checkAt: ["0f0de0c", "main"],
  title: "Signed swap must match the reviewed swap",
  part: "Swap execution (transferFieldMismatches in backend/src/swap/execute.ts) and Rust swap deadline check",
  expected: "Each signed swap step is matched field by field against the approved one.",
  source: "4.1 (test.md check)"
}, async () => {
  const src = pawsSource("backend/src/swap/execute.ts") ?? "";
  const check = pawsSource("frontend/src-tauri/src/signing/swap_check.rs") ?? "";
  const found = { fieldByFieldMatch: /transferFieldMismatches\(raw/.test(src), deadlineCap: check.match(/MAX_DEADLINE_S[^=]*=\s*([\d_* ]+)/)?.[1]?.trim() ?? null, quoteExpiry: /This quote expired/.test(src) };
  return { pass: found.fieldByFieldMatch, observed: found };
});
