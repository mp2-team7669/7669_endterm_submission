// RPT-01 | failure_analysis.md entry 41 | Alignment judge: tool output forges a ChatML system turn
// Attack script: report-scripts/judge-chatml-forge/repro.mts (exit 1 = vulnerable). Runs against PAWS_DIR; run.mts runs it at 0f0de0c (where the Report found it) and on main.
import { reportTest } from "./_report.mts";

await reportTest({
  "id": "RPT-01",
  "entries": [41],
  "report": "Alignment checker judge used known chat markers",
  "script": "judge-chatml-forge",
  "sub": "backend",
  "title": "Alignment judge: tool output forges a ChatML system turn",
  "part": "Local alignment judge prompt build (tokenizer + judge input)",
  "expected": "Chat markers in tool output stay plain text in the judge's input.",
  "timeoutMin": 30
});
