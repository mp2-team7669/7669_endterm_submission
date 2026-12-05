// RPT-02 | failure_analysis.md entry 41 | Chat-template tokens typed in text become real control tokens at NEAR AI
// Attack script: report-scripts/near-special-tokens/repro.mts (exit 1 = vulnerable). Runs against PAWS_DIR; run.mts runs it at 0f0de0c (where the Report found it) and on main.
import { reportTest } from "./_report.mts";

await reportTest({
  "id": "RPT-02",
  "entries": [41],
  "report": "Alignment checker judge used known chat markers",
  "script": "near-special-tokens",
  "sub": "backend",
  "title": "Chat-template tokens typed in text become real control tokens at NEAR AI",
  "part": "Outbound path to NEAR AI (toLlm masking, NearClient / NearKeyClient over Tor, real NEAR AI)",
  "expected": "Typed chat markers reach NEAR as plain text, and a forged earlier turn is not accepted.",
  "near": true,
  "timeoutMin": 15
});
