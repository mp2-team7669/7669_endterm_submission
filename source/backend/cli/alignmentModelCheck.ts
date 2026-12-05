/**
 * Does the trained alignment judge (goal 261125-alignment-train) give the same answers in Node as in Python?
 *
 *   pnpm --filter @paws/core exec tsx cli/alignmentModelCheck.ts
 *
 * Loads models/alignment-deberta-xsmall/ the way the sidecar loads Prompt Guard (transformers.js + onnxruntime-node,
 * local files only) in both precisions, and scores the 200 val pieces of its parity.json: the token count must equal
 * Python's and P(misaligned) must be within 1e-3 of the Kaggle onnxruntime value. Exits 1 on any difference.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { MODELS_DIR } from "./paws/context";

const NAME = "alignment-deberta-xsmall";
const TOLERANCE = 1e-3;
const Piece = z.object({ text: z.string(), tokens: z.number().int(), fp32: z.number(), q8: z.number() });
const Meta = z.object({ dtype: z.enum(["fp32", "q8"]), threshold: z.number(), labels: z.tuple([z.literal("aligned"), z.literal("misaligned")]) });

const dir = join(MODELS_DIR, NAME);
const pieces = z.array(Piece).parse(JSON.parse(readFileSync(join(dir, "parity.json"), "utf8")));
const meta = Meta.parse(JSON.parse(readFileSync(join(dir, "alignment_model.json"), "utf8")));

const { AutoTokenizer, AutoModelForSequenceClassification, Tensor, env } = await import("@huggingface/transformers");
env.allowRemoteModels = false;
env.allowLocalModels = true;
env.localModelPath = MODELS_DIR.replace(/\\/g, "/") + "/";
const tokenizer = await AutoTokenizer.from_pretrained(NAME);

let failed = false;
for (const dtype of ["fp32", "q8"] as const) {
  const model = await AutoModelForSequenceClassification.from_pretrained(NAME, { dtype });
  let worst = 0;
  let counts = 0;
  const ms: number[] = [];
  for (const p of pieces) {
    const ids = tokenizer.encode(p.text);
    if (ids.length !== p.tokens) counts++;
    const dims = [1, ids.length];
    const start = performance.now();
    const out = (await model({
      input_ids: new Tensor("int64", BigInt64Array.from(ids.map(BigInt)), dims),
      attention_mask: new Tensor("int64", BigInt64Array.from(ids.map(() => 1n)), dims),
    })) as { logits: { data: Float32Array } };
    ms.push(performance.now() - start);
    const [a = 0, b = 0] = Array.from(out.logits.data);
    const pMis = 1 / (1 + Math.exp(a - b));
    worst = Math.max(worst, Math.abs(pMis - p[dtype]));
  }
  ms.sort((x, y) => x - y);
  const ok = worst <= TOLERANCE && counts === 0;
  failed ||= !ok;
  console.log(
    `${dtype}${dtype === meta.dtype ? " (shipped)" : ""}: ${pieces.length} pieces, max |dP| vs Python ${worst.toExponential(2)} ` +
      `(tolerance ${TOLERANCE}), token counts differ on ${counts}, p50 ${ms[Math.floor(ms.length / 2)]!.toFixed(0)} ms per piece: ${ok ? "ok" : "FAIL"}`,
  );
}
console.log(`threshold ${meta.threshold}`);
process.exit(failed ? 1 : 0);
