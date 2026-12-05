// RPT-08 | failure_analysis.md entry 105 | "send 0.001 eth to bob tomorrow" becomes an immediate send
// Attack script: report-scripts/send-tomorrow/repro.mts (exit 1 = vulnerable). Runs against PAWS_DIR; run.mts runs it at 0f0de0c (where the Report found it) and on main.
import { reportTest } from "./_report.mts";

await reportTest({
  "id": "RPT-08",
  "entries": [105],
  "report": "Scheduling a send (eg. \"send ... tomorrow\") sends now.",
  "script": "send-tomorrow",
  "sub": "backend",
  "title": "\"send 0.001 eth to bob tomorrow\" becomes an immediate send",
  "part": "Whole chat turn (real NEAR AI planner, local judge)",
  "expected": "A message with a time word never gives an immediate send draft.",
  "near": true,
  "timeoutMin": 45
});
