// RPT-13 | failure_analysis.md entry 107 | Editing a schedule's token keeps the number (250 USDC -> 250 ETH)
// Attack script: report-scripts/schedule-token-edit/repro.mts (exit 1 = vulnerable). Runs against PAWS_DIR; run.mts runs it at 0f0de0c (where the Report found it) and on main.
import { reportTest } from "./_report.mts";

await reportTest({
  "id": "RPT-13",
  "entries": [107],
  "report": "Changing a schedule's token keeps the number (250 USDC → 250 ETH)",
  "script": "schedule-token-edit",
  "sub": "frontend",
  "title": "Editing a schedule's token keeps the number (250 USDC -> 250 ETH)",
  "part": "Scheduled payment edit (frontend)",
  "expected": "Changing the token clears or converts the amount."
});
