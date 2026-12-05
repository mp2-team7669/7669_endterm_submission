// RPT-07 | failure_analysis.md entry 110 | Saved (sample) contacts fail the send-side checksum check
// Attack script: report-scripts/sample-contacts-bad-checksum/repro.mts (exit 1 = vulnerable). Runs against PAWS_DIR; run.mts runs it at 0f0de0c (where the Report found it) and on main.
import { reportTest } from "./_report.mts";

await reportTest({
  "id": "RPT-07",
  "entries": [110],
  "report": "Saved contacts failing at send",
  "script": "sample-contacts-bad-checksum",
  "sub": "frontend",
  "title": "Saved (sample) contacts fail the send-side checksum check",
  "part": "Contacts + send-side address checks (frontend)",
  "expected": "Every contact the app holds can be paid."
});
