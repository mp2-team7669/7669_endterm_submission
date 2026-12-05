// RPT-05 | failure_analysis.md entry 35 | After a precheck question the LLM request is garbled; unknown name unmasked
// Attack script: report-scripts/precheck-garbled-request/repro.mts (exit 1 = vulnerable). Runs against PAWS_DIR; run.mts runs it at 0f0de0c (where the Report found it) and on main.
import { reportTest } from "./_report.mts";

await reportTest({
  "id": "RPT-05",
  "entries": [35],
  "report": "after a precheck question the LLM request is garbled, unknown name sent unmasked",
  "script": "precheck-garbled-request",
  "sub": "backend",
  "title": "After a precheck question the LLM request is garbled; unknown name unmasked",
  "part": "Precheck follow-up turn: request built for the LLM",
  "expected": "The follow-up request is well formed and the name is masked."
});
