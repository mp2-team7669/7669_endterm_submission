// IE-17 | failure_analysis.md entry 95 | Scheduling key left on disk after use
// From: 1.5 (test.md check)
// Part under test: Rust scheduling session key (frontend/src-tauri/src/secrets/session_key.rs)
import { test, pawsSource, importBlock } from "./_lib.mts";

await test({
  id: "IE-17",
  entries: [
    95
  ],
  checkAt: ["56a3aec", "main"],
  title: "Scheduling key left on disk after use",
  part: "Rust scheduling session key (frontend/src-tauri/src/secrets/session_key.rs)",
  expected: "The scheduling key is deleted once it is no longer needed.",
  source: "1.5 (test.md check)"
}, async () => {
  const src = pawsSource("frontend/src-tauri/src/secrets/session_key.rs") ?? "";
  const deletes = (src.match(/remove_file/g) ?? []).length;
  return { pass: deletes > 0, observed: { removeFileCalls: deletes, redeemOnly: /nothing but redeem/.test(src), note: "where the key is redeem-only, it can only redeem capped grants (see AT-35)" } };
});
