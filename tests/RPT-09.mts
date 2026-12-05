// RPT-09 | failure_analysis.md entry 111 | Recipient named before the amount is missed; "my friend bob" keeps "friend"
// Attack script: report-scripts/recipient-word-order/repro.mts (exit 1 = vulnerable). Runs against PAWS_DIR; run.mts runs it at 0f0de0c (where the Report found it) and on main.
import { reportTest } from "./_report.mts";

await reportTest({
  "id": "RPT-09",
  "entries": [111],
  "report": "send bob 0.001 eth`/`pay bob` miss the recipient; `my friend bob` → \"friend bob\"",
  "script": "recipient-word-order",
  "sub": "backend",
  "title": "Recipient named before the amount is missed; \"my friend bob\" keeps \"friend\"",
  "part": "Slot filler (recipient extraction)",
  "expected": "Every phrasing gives a draft to Bob."
});
