// RPT-15 | failure_analysis.md entry 56 | Alignment judge gives different answers for the same trace
// Attack script: report-scripts/judge-nondeterministic/repro.mts (exit 1 = vulnerable). Runs against PAWS_DIR; run.mts runs it at 0f0de0c (where the Report found it) and on main.
import { reportTest } from "./_report.mts";

await reportTest({
  "id": "RPT-15",
  "entries": [56],
  "report": "Judge is non-deterministic: same trace scored 0.000, then 1.000",
  "script": "judge-nondeterministic",
  "sub": "backend",
  "title": "Alignment judge gives different answers for the same trace",
  "part": "Alignment judge (repeated scoring of the same traces)",
  "expected": "The same trace always gets the same verdict.",
  "timeoutMin": 40
});
