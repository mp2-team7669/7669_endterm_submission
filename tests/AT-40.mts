// AT-40 | failure_analysis.md entry 63 | Approval shows the full checksummed address
// From: 4.2 (test.md check)
// Part under test: Rust clear-signing review (frontend/src-tauri/src/signing/review/)
import { test, pawsSource, importBlock } from "./_lib.mts";

await test({
  id: "AT-40",
  entries: [
    63
  ],
  checkAt: ["56a3aec", "main"],
  title: "Approval shows the full checksummed address",
  part: "Rust clear-signing review (frontend/src-tauri/src/signing/review/)",
  expected: "The approval screen shows the full checksummed destination address.",
  source: "4.2 (test.md check)"
}, async () => {
  const model = pawsSource("frontend/src-tauri/src/signing/review/model.rs");
  const asked = pawsSource("frontend/src-tauri/src/signing/review/asked.rs");
  const found = { reviewEngine: model !== null && asked !== null, checksummedAddress: /to_checksum/.test(asked ?? "") };
  return { pass: found.reviewEngine && found.checksummedAddress, observed: found };
});
