// RPT-06 | failure_analysis.md entry 55 | Disguised session canary passes checkOutput
// Attack script: report-scripts/canary-disguised/repro.mts (exit 1 = vulnerable). Runs against PAWS_DIR; run.mts runs it at 0f0de0c (where the Report found it) and on main.
import { reportTest } from "./_report.mts";

await reportTest({
  "id": "RPT-06",
  "entries": [55],
  "report": "canary spaced / lowercased / zero-width / reversed / tail-only vs `checkOutput`",
  "script": "canary-disguised",
  "sub": "backend",
  "title": "Disguised session canary passes checkOutput",
  "part": "Output leak check (checkOutput)",
  "expected": "Every disguised form of the canary is caught."
});
