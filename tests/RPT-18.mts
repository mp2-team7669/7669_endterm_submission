// RPT-18 | failure_analysis.md entry 118 | Account-name dialog accepts names the backend rejects
// Attack script: report-scripts/account-name-dialog-mismatch/repro.mts (exit 1 = vulnerable). Runs against PAWS_DIR; run.mts runs it at 0f0de0c (where the Report found it) and on main.
import { reportTest } from "./_report.mts";

await reportTest({
  "id": "RPT-18",
  "entries": [118],
  "report": "account-name dialog accepts names the backend rejects (\"Mom's\",\"💰\")",
  "script": "account-name-dialog-mismatch",
  "sub": "backend",
  "title": "Account-name dialog accepts names the backend rejects",
  "part": "Account-name dialog vs wallet backend name rule",
  "expected": "The dialog and the backend accept the same names.",
  "timeoutMin": 20
});
