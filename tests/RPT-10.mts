// RPT-10 | failure_analysis.md entry 106 | Wallet "Main" overwrites "main" on a case-insensitive disk
// Attack script: report-scripts/wallet-name-case-overwrite/repro.mts (exit 1 = vulnerable). Runs against PAWS_DIR; run.mts runs it at 0f0de0c (where the Report found it) and on main.
import { reportTest } from "./_report.mts";

await reportTest({
  "id": "RPT-10",
  "entries": [106],
  "report": "Wallet \"Main\" overwrites \"main\" on Windows/macOS",
  "script": "wallet-name-case-overwrite",
  "sub": "backend",
  "title": "Wallet \"Main\" overwrites \"main\" on a case-insensitive disk",
  "part": "Wallet creation on a real FAT (case-insensitive) filesystem",
  "expected": "Creating \"Main\" is refused and main's key file is intact.",
  "timeoutMin": 20
});
