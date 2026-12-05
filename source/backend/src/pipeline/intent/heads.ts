/**
 * The leaf (44 intents) and parent (9 categories) logistic-regression heads, from heads.json
 * (training/src/training/export_heads.py): logits = W·x + b on the encoder's embedding.
 */
import { z } from "zod";

const Head = z.object({
  labels: z.array(z.string()).min(2),
  W: z.array(z.array(z.number())),
  b: z.array(z.number()),
});

export const HeadsFile = z.object({
  run: z.string(),
  backbone: z.string(),
  embedding_dim: z.number().int().positive(),
  leaf: Head,
  parent: Head,
  leaf_to_parent: z.record(z.string(), z.string()),
  leaf_parent_index: z.array(z.number().int().nonnegative()),
  alpha: z.number(),
});
export type HeadsFile = z.infer<typeof HeadsFile>;

class Linear {
  private readonly w: Float64Array;
  private readonly b: Float64Array;

  constructor(
    name: string,
    head: z.infer<typeof Head>,
    readonly dim: number,
  ) {
    const k = head.labels.length;
    if (head.W.length !== k || head.b.length !== k || head.W.some((r) => r.length !== dim)) {
      throw new Error(`heads.json ${name}: W must be ${k}×${dim} and b ${k}`);
    }
    this.w = Float64Array.from(head.W.flat());
    this.b = Float64Array.from(head.b);
  }

  logits(x: ArrayLike<number>): Float64Array {
    const k = this.b.length;
    const out = new Float64Array(k);
    for (let r = 0; r < k; r++) {
      let s = this.b[r]!;
      const off = r * this.dim;
      for (let i = 0; i < this.dim; i++) s += this.w[off + i]! * x[i]!;
      out[r] = s;
    }
    return out;
  }
}

export class Heads {
  readonly labels: readonly string[];
  readonly parentLabels: readonly string[];
  readonly leafToParent: Readonly<Record<string, string>>;
  readonly leafParentIndex: readonly number[];
  readonly dim: number;
  private readonly leaf: Linear;
  private readonly parent: Linear;

  constructor(file: HeadsFile) {
    this.dim = file.embedding_dim;
    this.labels = file.leaf.labels;
    this.parentLabels = file.parent.labels;
    this.leafToParent = file.leaf_to_parent;
    this.leafParentIndex = file.leaf_parent_index;
    if (file.leaf_parent_index.length !== this.labels.length) throw new Error("heads.json: leaf_parent_index length");
    for (const [i, l] of this.labels.entries()) {
      if (this.parentLabels[file.leaf_parent_index[i]!] !== file.leaf_to_parent[l]) {
        throw new Error(`heads.json: leaf_parent_index disagrees with leaf_to_parent for ${l}`);
      }
    }
    this.leaf = new Linear("leaf", file.leaf, this.dim);
    this.parent = new Linear("parent", file.parent, this.dim);
  }

  logits(x: ArrayLike<number>): { leaf: Float64Array; parent: Float64Array } {
    if (x.length !== this.dim) throw new Error(`embedding has ${x.length} dims, heads expect ${this.dim}`);
    return { leaf: this.leaf.logits(x), parent: this.parent.logits(x) };
  }
}
