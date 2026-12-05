// RPT-04 | failure_analysis.md entry 104 | Swap screen signs a fresh quote after the PIN
// Attack script: report-scripts/swap-requote-after-pin/repro.mts (exit 1 = vulnerable). Runs against PAWS_DIR; run.mts runs it at 0f0de0c (where the Report found it) and on main.
import { reportTest } from "./_report.mts";

await reportTest({
  "id": "RPT-04",
  "entries": [104],
  "report": "Swap during signing is a fresh quote, never compared with the approved quote.",
  "script": "swap-requote-after-pin",
  "sub": "frontend",
  "title": "Swap screen signs a fresh quote after the PIN",
  "part": "Swap screen signing flow (frontend)",
  "expected": "Only the approved swap is signed; no lower minimum output without a new review."
});
