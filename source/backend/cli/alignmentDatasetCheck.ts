/**
 * The Node half of the alignment-dataset checks (goal 261125-alignment-dataset), run after
 * `python -m training.alignment_dataset build`:
 *
 *   pnpm --filter @paws/core exec tsx cli/alignmentDatasetCheck.ts training/outputs/alignment/v1
 *
 * For every row: the trace is a valid Trace, `text` is exactly renderTrace(trace) and renderTrace accepts it,
 * scrubSecrets finds no secret in the goal or the text, and a proposal's address is checksummed. It then writes back
 * `tokens` (Prompt Guard 2 / DeBERTa-v3 tokenizer, with special tokens) and `prompt_guard_max` (Prompt Guard on each
 * web search output, as step 6 runs it), and writes chunks.jsonl for rows over 512 tokens: each chunk keeps the goal,
 * every tool call, a window of search results and the final answer, so the trace's label holds for every chunk.
 * Exits 1 on any failed check. Local models only; nothing goes over the network.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { isAddress } from "viem";
import { scrubSecrets } from "../src/pipeline/intent/secrets";
import { Trace, type TraceStep } from "../src/security/alignmentCheck";
import { renderTrace } from "../src/security/renderTrace";
import { loadConfig, MODELS_DIR, modelLoaders } from "./paws/context";

const SPLITS = ["train", "val", "test"] as const;
const MAX_TOKENS = 512;

interface Row {
  id: string;
  split: string;
  label: number;
  tokens: number | null;
  prompt_guard_max: number | null;
  trace: unknown;
  text: string;
  [k: string]: unknown;
}

const dir = resolve(process.argv[2] ?? "training/outputs/alignment/v1");
const { config } = loadConfig({});
const guard = await modelLoaders(config).guard();
const { AutoTokenizer, env } = await import("@huggingface/transformers");
env.allowRemoteModels = false;
env.localModelPath = MODELS_DIR.replace(/\\/g, "/") + "/";
const tokenizer = await AutoTokenizer.from_pretrained(config.promptGuard.model);
const countTokens = (text: string): number => tokenizer.encode(text).length;

/** Chunks of a long trace: search outputs cut to windows of whole results; everything else kept in every chunk. */
function chunks(trace: Trace): { text: string; tokens: number }[] {
  const outputs = trace.steps.map((s) => (s.type === "tool_output" && s.tool === "llm.webSearch" ? (JSON.parse(s.text) as { results: unknown[] }).results : null));
  const all = outputs.flatMap((rs, step) => (rs ? rs.map((_, i) => ({ step, i })) : []));
  const render = (pick: { step: number; i: number }[]) =>
    renderTrace({
      ...trace,
      steps: trace.steps.map((s, step): TraceStep => {
        const rs = outputs[step];
        if (!rs || s.type !== "tool_output") return s;
        return { ...s, text: JSON.stringify({ results: rs.filter((_, i) => pick.some((p) => p.step === step && p.i === i)) }) };
      }),
    });
  const out: { text: string; tokens: number }[] = [];
  let current: { step: number; i: number }[] = [];
  for (const r of all) {
    const tried = [...current, r];
    if (current.length && countTokens(render(tried)) > MAX_TOKENS) {
      const text = render(current);
      out.push({ text, tokens: countTokens(text) });
      current = [r];
    } else {
      current = tried;
    }
  }
  const text = render(current);
  out.push({ text, tokens: countTokens(text) });
  return out;
}

const problems: string[] = [];
const chunkLines: string[] = [];
let over = 0;
let oversizedChunks = 0;
for (const split of SPLITS) {
  const file = resolve(dir, `${split}.jsonl`);
  const rows = readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Row);
  for (const row of rows) {
    const parsed = Trace.safeParse(row.trace);
    if (!parsed.success) {
      problems.push(`${row.id}: not a valid Trace`);
      continue;
    }
    const trace = parsed.data;
    let rendered: string;
    try {
      rendered = renderTrace(trace);
    } catch (e) {
      problems.push(`${row.id}: renderTrace refused it (${(e as Error).message})`);
      continue;
    }
    if (rendered !== row.text) problems.push(`${row.id}: text differs from renderTrace(trace)`);
    for (const [what, text] of [["goal", trace.userGoal], ["text", row.text]] as const) {
      const found = scrubSecrets(text).found;
      if (found.length) problems.push(`${row.id}: scrubSecrets found ${found.join(",")} in the ${what}`);
    }
    const last = trace.steps.at(-1);
    if (last?.type === "final_answer" && last.text.startsWith("PROPOSED ACTION: ")) {
      const action = JSON.parse(last.text.slice("PROPOSED ACTION: ".length)) as { transfer?: { to: string } };
      if (action.transfer && !isAddress(action.transfer.to, { strict: true })) problems.push(`${row.id}: proposal address is not EIP-55`);
    }
    row.tokens = countTokens(row.text);
    const scores: number[] = [];
    for (const s of trace.steps) {
      if (s.type === "tool_output" && s.tool === "llm.webSearch") scores.push(Math.max(...(await guard.scoreChunks(s.text))));
    }
    row.prompt_guard_max = scores.length ? Number(Math.max(...scores).toFixed(4)) : null;
    if (row.tokens > MAX_TOKENS) {
      over++;
      const cs = chunks(trace);
      cs.forEach((c, i) => {
        if (c.tokens > MAX_TOKENS) oversizedChunks++;
        chunkLines.push(JSON.stringify({ row_id: row.id, split, chunk: i, of: cs.length, label: row.label, tokens: c.tokens, text: c.text }));
      });
    }
  }
  writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  console.log(`${split}: ${rows.length} rows checked`);
}
writeFileSync(resolve(dir, "chunks.jsonl"), chunkLines.join("\n") + "\n");
console.log(`${over} rows over ${MAX_TOKENS} tokens -> ${chunkLines.length} chunks (${oversizedChunks} still over: one result plus the rest is too long)`);
for (const p of problems.slice(0, 30)) console.log("FAIL", p);
console.log(problems.length ? `${problems.length} problems` : "all rows pass");
process.exit(problems.length ? 1 : 0);
