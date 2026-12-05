// RPT-16 | failure_analysis.md entry 96 | 10-minute idle lock never fires while the window keeps getting focus
// Attack script: report-scripts/idle-lock-focus-reset/repro.mts (exit 1 = vulnerable). Runs against PAWS_DIR; run.mts runs it at 0f0de0c (where the Report found it) and on main.
import { reportTest } from "./_report.mts";

await reportTest({
  "id": "RPT-16",
  "entries": [96],
  "report": "10-minute idle lock never fires if you keep focusing the window",
  "script": "idle-lock-focus-reset",
  "sub": "frontend",
  "title": "10-minute idle lock never fires while the window keeps getting focus",
  "part": "Inactivity lock (frontend)",
  "expected": "The wallet locks after 10 idle minutes even with focus events."
});
