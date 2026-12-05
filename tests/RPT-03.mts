// RPT-03 | failure_analysis.md entry 18 | Amount glued to an address leaks the address to the model
// Attack script: report-scripts/mask-glued-address/repro.mts (exit 1 = vulnerable). Runs against PAWS_DIR; run.mts runs it at 0f0de0c (where the Report found it) and on main.
import { reportTest } from "./_report.mts";

await reportTest({
  "id": "RPT-03",
  "entries": [18],
  "report": "toLlm() leaks full address to NEAR AI when an amount precedes it",
  "script": "mask-glued-address",
  "sub": "backend",
  "title": "Amount glued to an address leaks the address to the model",
  "part": "Masking (toLlm) and the last outbound scan",
  "expected": "The address is masked whole; nothing of it reaches the model."
});
