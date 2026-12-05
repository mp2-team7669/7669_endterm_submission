/**
 * Reads one JSON string per line on stdin, writes one JSON result per line on stdout:
 * { text, entities: [{ type, value, start, end }], flags } (flags as in the Python reference).
 * training/ calls this so normalisation exists only once (in TypeScript).
 * This is the bare normaliser, identical to Python: it does not scrub secrets.
 *
 *   echo '"Send 5 USDC to Bob"' | pnpm --silent --filter @paws/core normalise
 */
import { createInterface } from "node:readline";
import { normalise } from "../src/pipeline/intent/normalise";

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

for await (const raw of rl) {
  const line = raw.replace(/^﻿/, ""); // PowerShell pipes add a BOM
  if (line.trim() === "") continue;
  const text: unknown = JSON.parse(line);
  if (typeof text !== "string") throw new Error(`expected a JSON string per line, got: ${line}`);
  process.stdout.write(JSON.stringify(normalise(text)) + "\n");
}
