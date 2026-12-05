// AT-36 | failure_analysis.md entry 92 | "Pay now" / resume on a withheld scheduled payment needs the PIN
// From: 2.2 (test.md check)
// Part under test: Rust schedule commands (resume_schedule, approve_missed_occurrence in commands/schedules.rs)
import { test, pawsSource, importBlock } from "./_lib.mts";

await test({
  id: "AT-36",
  entries: [
    92
  ],
  checkAt: ["56a3aec", "main"],
  title: "\"Pay now\" / resume on a withheld scheduled payment needs the PIN",
  part: "Rust schedule commands (resume_schedule, approve_missed_occurrence in commands/schedules.rs)",
  expected: "Both commands take the PIN and check it (valid_pin).",
  source: "2.2 (test.md check)"
}, async () => {
  const src = pawsSource("frontend/src-tauri/src/commands/schedules.rs") ?? "";
  const sig = (n: string) => { const i = src.indexOf(`pub async fn ${n}(`); return i < 0 ? "" : src.slice(i, src.indexOf("{", i)); };
  const found = { resumeTakesPin: /pin/.test(sig("resume_schedule")), approveMissedTakesPin: /pin/.test(sig("approve_missed_occurrence")), pinChecked: /valid_pin/.test(src) };
  return { pass: found.resumeTakesPin && found.approveMissedTakesPin && found.pinChecked, observed: found };
});
