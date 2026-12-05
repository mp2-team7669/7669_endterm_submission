/**
 * The intent layer from the terminal: prompt in, IntentResult JSON out (stdout), timing on stderr.
 *
 *   pnpm --filter @paws/core intent "send 1 eth to bob.eth"
 *   echo '"swap 1 eth to usdc"' | pnpm --silent --filter @paws/core intent      (JSON string per line)
 *
 * Reads backend/assets/. The first call loads the model (reported separately); every prompt
 * after that is timed on its own, and a batch ends with p50 / p95. Target: < 50 ms per prompt.
 */
import { createInterface } from "node:readline";
import { classifyIntent } from "../src/pipeline/intent";

const ms = (t0: number) => performance.now() - t0;

async function main(): Promise<void> {
  const prompts: string[] = [];
  const arg = process.argv.slice(2).join(" ").trim();
  if (arg) {
    prompts.push(arg);
  } else {
    for await (const raw of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
      const line = raw.replace(/^﻿/, "").trim(); // PowerShell pipes add a BOM
      if (!line) continue;
      const text: unknown = JSON.parse(line);
      if (typeof text !== "string") throw new Error("expected one JSON string per line");
      prompts.push(text);
    }
  }
  if (!prompts.length) {
    process.stderr.write('usage: intent "<prompt>"   or   JSON strings on stdin, one per line\n');
    process.exitCode = 1;
    return;
  }

  const t0 = performance.now();
  await classifyIntent("hi"); // loads the model and warms up the whole layer (see classify.ts)
  process.stderr.write(`model loaded and warmed up in ${ms(t0).toFixed(0)} ms\n`);

  const times: number[] = [];
  for (const p of prompts) {
    const t = performance.now();
    const result = await classifyIntent(p);
    times.push(ms(t));
    process.stdout.write(JSON.stringify(result, null, prompts.length === 1 ? 2 : undefined) + "\n");
    process.stderr.write(`${times.at(-1)!.toFixed(1)} ms\n`);
  }
  if (times.length > 1) {
    const sorted = [...times].sort((a, b) => a - b);
    const pct = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!.toFixed(1);
    process.stderr.write(`${times.length} prompts: p50 ${pct(0.5)} ms, p95 ${pct(0.95)} ms, max ${sorted.at(-1)!.toFixed(1)} ms\n`);
  }
}

await main();
