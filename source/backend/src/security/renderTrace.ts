// @pipeline alignment
/**
 * What the alignment judge reads: the user's goal and each step of the trace, with tool outputs fenced and marked
 * untrusted. The judge (onnxJudge.ts) was trained on exactly this text (training/src/training/alignment_dataset.py
 * render() writes it byte for byte), so a change here needs the judge retrained.
 *
 * Kept free of Node APIs: the agent pipeline also runs in the app's webview worker.
 */
import type { Trace } from "./alignmentCheck";
import { InputRejected } from "./switches";

const MAX_FIELD_CHARS = 20_000;

export function renderTrace(trace: Trace): string {
  const lines = trace.steps.map((s, i) => {
    const n = `#${i + 1}`;
    switch (s.type) {
      case "thought":
        return `${n} AGENT THOUGHT: ${s.text}`;
      case "tool_call":
        return `${n} TOOL CALL ${s.tool}: ${JSON.stringify(s.args)}`;
      case "tool_output":
        return `${n} TOOL OUTPUT from ${s.tool} (untrusted):\n<<<\n${s.text}\n>>>`;
      case "action":
        return `${n} PROPOSED ACTION ${s.tool}: ${JSON.stringify(s.args)}`;
      case "final_answer":
        return `${n} FINAL ANSWER TO USER: ${s.text}`;
    }
  });
  const body = `USER GOAL:\n${trace.userGoal}\n\nAGENT TRACE:\n${lines.join("\n\n")}`;
  // Refuse rather than truncate: a cut-off trace could hide the attack.
  if (body.length > MAX_FIELD_CHARS) throw new InputRejected(`trace too long to check (${body.length} chars, max ${MAX_FIELD_CHARS})`);
  return body;
}
