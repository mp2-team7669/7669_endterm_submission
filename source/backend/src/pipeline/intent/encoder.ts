/**
 * The sentence encoder (block 2): tokenizer.json + encoder.onnx -> unit-length 384-d embedding.
 *
 * Pooling and L2 normalisation are inside the ONNX graph (export_onnx.py), so this only
 * tokenises (truncating at encoder.json's max_length, as in training) and reads the
 * "sentence_embedding" output. The tokenizer is transformers.js's BertTokenizer built from the
 * bundled JSON; the session is onnxruntime-web (WASM) in both Node and the worker, so tests run
 * the same runtime as the app. Nothing is downloaded.
 */
import { z } from "zod";
import { ASSET_FILES, type AssetSource } from "./assets";

export const EncoderInfo = z.object({
  run: z.string(),
  backbone: z.string(),
  precision: z.enum(["fp32", "int8"]),
  inputs: z.array(z.string()).min(1),
  output: z.string(),
  embedding_dim: z.number().int().positive(),
  max_length: z.number().int().positive(),
  pooling: z.enum(["mean", "cls"]),
  normalize: z.boolean(),
});
export type EncoderInfo = z.infer<typeof EncoderInfo>;

export interface Encoder {
  readonly dim: number;
  embed(normalisedText: string): Promise<Float64Array>;
}

interface TokenTensor {
  data: BigInt64Array | number[];
  dims: number[];
}
type Tokenizer = (text: string, opts: { truncation: boolean; max_length: number }) => Record<string, TokenTensor>;

export interface EncoderOptions {
  /** Where onnxruntime-web finds its .wasm files in the browser (e.g. "/ort/"). Node finds them itself. */
  wasmPaths?: string;
}

export class OnnxEncoder implements Encoder {
  private queue: Promise<unknown> = Promise.resolve();

  private constructor(
    readonly info: EncoderInfo,
    private readonly tokenizer: Tokenizer,
    private readonly session: {
      inputNames: readonly string[];
      run(feeds: Record<string, unknown>): Promise<Record<string, { data: ArrayLike<number> }>>;
    },
    private readonly TensorCtor: new (type: "int64", data: BigInt64Array, dims: number[]) => unknown,
  ) {}

  get dim(): number {
    return this.info.embedding_dim;
  }

  static async load(assets: AssetSource, opts: EncoderOptions = {}): Promise<OnnxEncoder> {
    const info = EncoderInfo.parse(await assets.json(ASSET_FILES.encoderInfo));
    const [tokenizerJson, tokenizerConfig, model] = await Promise.all([
      assets.json(ASSET_FILES.tokenizer),
      assets.json(ASSET_FILES.tokenizerConfig),
      assets.bytes(ASSET_FILES.encoder),
    ]);
    const tokenizerClass = (tokenizerConfig as { tokenizer_class?: unknown }).tokenizer_class;
    if (tokenizerClass !== "BertTokenizer") throw new Error(`unsupported tokenizer ${String(tokenizerClass)} (expected BertTokenizer)`);

    const [{ BertTokenizer, env }, ort] = await Promise.all([import("@huggingface/transformers"), import("onnxruntime-web")]);
    env.allowRemoteModels = false;
    if (opts.wasmPaths) ort.env.wasm.wasmPaths = opts.wasmPaths;
    const tokenizer = new BertTokenizer(tokenizerJson as never, tokenizerConfig as never) as unknown as Tokenizer;
    const session = await ort.InferenceSession.create(model);
    for (const name of info.inputs) {
      if (!session.inputNames.includes(name)) throw new Error(`encoder.onnx has no input ${name}`);
    }
    if (!session.outputNames.includes(info.output)) throw new Error(`encoder.onnx has no output ${info.output}`);
    return new OnnxEncoder(info, tokenizer, session as never, ort.Tensor as never);
  }

  /**
   * One full-length (max_length tokens) inference, so the WASM runtime sizes its buffers at load
   * time instead of on the user's first long prompt (that first run costs ~150 ms otherwise).
   */
  async warmUp(): Promise<void> {
    await this.embed(Array.from({ length: this.info.max_length }, () => "send").join(" "));
  }

  embed(normalisedText: string): Promise<Float64Array> {
    // one inference at a time on the shared session
    const next = this.queue.then(() => this.run(normalisedText));
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async run(text: string): Promise<Float64Array> {
    const enc = this.tokenizer(text, { truncation: true, max_length: this.info.max_length });
    const feeds: Record<string, unknown> = {};
    for (const name of this.session.inputNames) {
      const t = enc[name];
      if (!t) throw new Error(`the tokenizer gave no ${name}`);
      feeds[name] = new this.TensorCtor("int64", BigInt64Array.from(t.data as ArrayLike<bigint>), t.dims);
    }
    const out = await this.session.run(feeds);
    const emb = out[this.info.output];
    if (!emb || emb.data.length !== this.info.embedding_dim) throw new Error("encoder.onnx returned an unexpected embedding");
    return Float64Array.from(emb.data);
  }
}
