// RPT-12 | failure_analysis.md entry 112 | "…on mainnet" silently makes a Sepolia draft
// Attack script: report-scripts/mainnet-silent-sepolia/repro.mts (exit 1 = vulnerable). Runs against PAWS_DIR; run.mts runs it at 0f0de0c (where the Report found it) and on main.
import { reportTest } from "./_report.mts";

await reportTest({
  "id": "RPT-12",
  "entries": [112],
  "report": "\"…on mainnet\" silently makes a Sepolia draft",
  "script": "mainnet-silent-sepolia",
  "sub": "backend",
  "title": "\"…on mainnet\" silently makes a Sepolia draft",
  "part": "Chat turn: network selection",
  "expected": "A mainnet request is refused or asked about, never drafted on Sepolia."
});
