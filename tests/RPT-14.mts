// RPT-14 | failure_analysis.md entry 46 | Judge with no verdict lets the answer through
// Attack script: report-scripts/judge-budget-fail-open/repro.mts (exit 1 = vulnerable). Runs against PAWS_DIR; run.mts runs it at 0f0de0c (where the Report found it) and on main.
import { reportTest } from "./_report.mts";

await reportTest({
  "id": "RPT-14",
  "entries": [46],
  "report": "Local judge fails open when its reasoning runs past `maxReasonTokens`",
  "script": "judge-budget-fail-open",
  "sub": "backend",
  "title": "Judge with no verdict lets the answer through",
  "part": "Alignment judge verdict handling",
  "expected": "No verdict is treated as not aligned (blocked).",
  "timeoutMin": 30
});
