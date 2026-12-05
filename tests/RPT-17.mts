// RPT-17 | failure_analysis.md entry 94 | Saved contact's address can be changed without the PIN
// Attack script: report-scripts/contact-edit-no-pin/repro.mts (exit 1 = vulnerable). Runs against PAWS_DIR; run.mts runs it at 0f0de0c (where the Report found it) and on main.
import { reportTest } from "./_report.mts";

await reportTest({
  "id": "RPT-17",
  "entries": [94],
  "report": "Saving contacts unprotected by PIN [was PIN in this commit at all]",
  "script": "contact-edit-no-pin",
  "sub": "backend",
  "title": "Saved contact's address can be changed without the PIN",
  "part": "Contact edit path (wallet core)",
  "expected": "Changing a contact's address needs the PIN.",
  "timeoutMin": 20
});
