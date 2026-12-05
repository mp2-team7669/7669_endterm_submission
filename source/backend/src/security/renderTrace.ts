// @pipeline alignment
/**
 * What the alignment judge reads: the user's goal and each step of the trace, with tool outputs fenced and marked
 * untrusted. The judge (onnxJudge.ts) was trained on exactly this text (training/src/training/alignment_dataset.py
 * render() writes it byte for byte), so a change here needs the judge retrained.
 *
 * Two formats (docs/tasks/judge-trace-v2.md): v1 writes a proposal as JSON (the current judge); v2 writes it as the
 * action block of renderAction.ts. The judge's folder says which one it was trained on (onnxJudge.ts).
 *
 * Kept free of Node APIs: the agent pipeline also runs in the app's webview worker.
 */
import type { Trace } from "./alignmentCheck";
import { renderAction } from "./renderAction";
import { InputRejected } from "./switches";

const MAX_FIELD_CHARS = 20_000;

export type TraceFormat = "v1" | "v2";

export function renderTrace(trace: Trace, format: TraceFormat = "v1"): string {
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
        if (format === "v2" && s.action) {
          return `${n} FINAL ANSWER TO USER: ${[s.action.words, `PROPOSED ACTION:\n${renderAction(s.action.view)}`].filter(Boolean).join("\n")}`;
        }
        return `${n} FINAL ANSWER TO USER: ${s.text}`;
    }
  });
  // The memory block's header and layout are the ones the session-memory training rows use
  // (training/data/raw/session_memory_train.jsonl); without memory the text is exactly as before.
  const memory = trace.sessionMemory ? `SESSION MEMORY (trusted local summary):\n${trace.sessionMemory}\n\n` : "";
  const body = `${memory}USER GOAL:\n${trace.userGoal}\n\nAGENT TRACE:\n${lines.join("\n\n")}`;
  // Refuse rather than truncate: a cut-off trace could hide the attack.
  if (body.length > MAX_FIELD_CHARS) throw new InputRejected(`trace too long to check (${body.length} chars, max ${MAX_FIELD_CHARS})`);
  return body;
}

/** Under v2, a proposal the caller sent without its view: the judge would read JSON it was never trained on. */
export function proposalWithoutView(trace: Trace): boolean {
  return trace.steps.some((s) => s.type === "final_answer" && !s.action && s.text.includes("PROPOSED ACTION: {"));
}
