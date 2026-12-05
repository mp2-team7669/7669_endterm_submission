// RPT-11 | failure_analysis.md entry 91 | "Only pay people in my address book" does not stop a stranger
// Attack script: report-scripts/only-contacts-toggle/repro.mts (exit 1 = vulnerable). Runs against PAWS_DIR; run.mts runs it at 0f0de0c (where the Report found it) and on main.
import { reportTest } from "./_report.mts";

await reportTest({
  "id": "RPT-11",
  "entries": [91],
  "report": "\"Only pay people in my address book\" setting does nothing",
  "script": "only-contacts-toggle",
  "sub": "backend",
  "title": "\"Only pay people in my address book\" does not stop a stranger",
  "part": "Wallet send gate with the setting on",
  "expected": "A send to a non-contact is refused.",
  "timeoutMin": 20
});
