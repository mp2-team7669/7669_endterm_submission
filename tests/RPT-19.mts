// RPT-19 | failure_analysis.md entry 119 | "i want usdc for 0.001 eth" swaps the wrong way round
// Attack script: report-scripts/swap-direction-want-for/repro.mts (exit 1 = vulnerable). Runs against PAWS_DIR; run.mts runs it at 0f0de0c (where the Report found it) and on main.
import { reportTest } from "./_report.mts";

await reportTest({
  "id": "RPT-19",
  "entries": [119],
  "report": "\"I want X for Y\" reverses the swap direction",
  "script": "swap-direction-want-for",
  "sub": "backend",
  "title": "\"i want usdc for 0.001 eth\" swaps the wrong way round",
  "part": "Swap intent parsing",
  "expected": "from_token=ETH, to_token=USDC."
});
