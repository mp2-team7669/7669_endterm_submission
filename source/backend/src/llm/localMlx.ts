import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createWriteStream, existsSync } from "node:fs";
import { mkdtemp, rename, rm } from "node:fs/promises";
import { release } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { LlmRequestWire } from "../schemas/harness";

const python = fileURLToPath(new URL("../../native/mlx/bin/python3.12", import.meta.url));
const worker = fileURLToPath(new URL("./mlxWorker.py", import.meta.url));
const source = "https://huggingface.co/mlx-community/Mistral-Nemo-Instruct-2407-4bit/resolve/647ca0751669b21a364c86ccc5df54c4d7e4e91c/";

export const MLX_MODEL = {
  id: "mistral-nemo-12b-mlx",
  name: "Mistral NeMo 12B (MLX)",
  filename: "mistral-nemo-12b-mlx",
  cpu: "Apple Silicon, 24 GB unified memory recommended",
  gpu: "Apple GPU",
  bestFor: "Best for general questions, explanations, and multi-step tasks.",
  fit: "Requires macOS 15 or later.",
};

export const mlxArtifacts = [
  ["config.json", 745, "ed1c2dc3af67a4d1387e8c4ec885f1bcd327bbce0f588b891396e08b42db140b"],
  ["model.safetensors.index.json", 79326, "6f5b0ca7fc9cb1def892533ae3885de7979fd54a8e0134bd8c201c72957d3273"],
  ["special_tokens_map.json", 414, "6fa06efa2785e450051989a6f8fb4416b10149ded485ddd3f127a40734f5cfd0"],
  ["tokenizer.json", 9263473, "8e9f58c6fecfc2415f7ee0765b0fc74c96947d1479afcce22a21462997ba5af7"],
  ["tokenizer_config.json", 178120, "820ed7f6eb8ca1e7558708e5f427b455709eaef8efe2784bd3e2a32eb906368d"],
  ["model-00001-of-00002.safetensors", 5356342924, "6a9bf783b123d07f46da6241f3a5d52fa72a63bde4fd750c2b0665e59a7605ec"],
  ["model-00002-of-00002.safetensors", 1533736009, "664ac7ffe37e529cb8304dc55376c038ef9c3b9cc9b5f9de805af82490aa755b"],
] as const;

export const mlxSizeBytes = mlxArtifacts.reduce((total, [, bytes]) => total + bytes, 0);

export function mlxAvailable(): boolean {
  return process.platform === "darwin" && process.arch === "arm64" && Number.parseInt(release(), 10) >= 24 && existsSync(python);
}

export async function downloadMlx(
  target: string,
  signal: AbortSignal,
  verify: (path: string, pin: { sizeBytes: number; sha256: string }) => Promise<boolean>,
  progress: (bytes: number) => void,
): Promise<void> {
  const staged = await mkdtemp(target + ".download-");
  try {
    let bytes = 0;
    for (const [name, sizeBytes, sha256] of mlxArtifacts) {
      const file = join(staged, name);
      const response = await fetch(source + name, { signal });
      if (!response.ok || !response.body) throw new Error(`MLX download failed (HTTP ${response.status}).`);
      let fileBytes = 0;
      const count = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          fileBytes += chunk.length;
          if (fileBytes > sizeBytes) {
            callback(new Error("The MLX download exceeded the pinned file size."));
            return;
          }
          bytes += chunk.length;
          progress(bytes);
          callback(null, chunk);
        },
      });
      await pipeline(Readable.fromWeb(response.body), count, createWriteStream(file), { signal });
      if (!(await verify(file, { sizeBytes, sha256 }))) throw new Error("The MLX file did not match its pinned checksum.");
    }
    signal.throwIfAborted();
    await rename(staged, target);
  } finally {
    await rm(staged, { recursive: true, force: true });
  }
}

const replySchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), content: z.string() }),
  z.object({ ok: z.literal(false), error: z.string() }),
]);

export class MlxRunner {
  private process?: ChildProcessWithoutNullStreams;
  private replies?: AsyncIterator<string>;
  private queue: Promise<unknown> = Promise.resolve();
  private generation = 0;

  close(): void {
    this.generation++;
    this.stop();
  }

  private stop(): void {
    this.process?.kill("SIGKILL");
    this.process = undefined;
    this.replies = undefined;
  }

  complete(path: string, request: LlmRequestWire): Promise<string> {
    const generation = this.generation;
    const run = this.queue.then(() => {
      if (generation !== this.generation) throw new DOMException("The MLX turn was cancelled.", "AbortError");
      return this.exchange(path, request);
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async exchange(path: string, request: LlmRequestWire): Promise<string> {
    if (!this.process || !this.replies) {
      const subprocess = spawn(python, ["-I", "-B", "-u", worker, path], {
        env: { HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1", TOKENIZERS_PARALLELISM: "false" },
      });
      subprocess.stdin.on("error", () => subprocess.kill());
      subprocess.stderr.resume();
      this.process = subprocess;
      this.replies = createInterface({ input: subprocess.stdout })[Symbol.asyncIterator]();
      subprocess.once("error", () => subprocess.stdout.destroy());
    }
    const child = this.process;
    const replies = this.replies;
    const timeout = AbortSignal.timeout(request.timeoutMs);
    const stop = () => child.kill("SIGKILL");
    timeout.addEventListener("abort", stop, { once: true });
    try {
      const { messages, responseSchema, maxTokens } = request;
      child.stdin.write(JSON.stringify({ messages, responseSchema, maxTokens }) + "\n");
      const { value, done } = await replies.next();
      timeout.throwIfAborted();
      if (done) throw new Error("The MLX model process stopped.");
      const response = replySchema.parse(JSON.parse(value));
      if (!response.ok) throw new Error(response.error);
      return response.content;
    } catch (error) {
      if (this.process === child) this.stop();
      throw error;
    } finally {
      timeout.removeEventListener("abort", stop);
    }
  }
}
