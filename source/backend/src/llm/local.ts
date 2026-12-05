/**
 * Local LLM manager and client running on-device via node-llama-cpp.
 *
 * Runs completely locally without Tor, OHTTP, or DCAP attestation, and skips
 * cloud privacy masking since prompts and outputs never leave this device.
 * Dynamically imports `node-llama-cpp` so worker and Vite bundles never bundle it.
 */
import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { cpus, platform, totalmem } from "node:os";
import { join } from "node:path";
import { downloadMlx, MLX_MODEL, MlxRunner, mlxArtifacts, mlxAvailable, mlxSizeBytes } from "./localMlx";
import type { LlmErrorKind, LlmRequestWire, LlmResponse } from "../schemas/harness";
import {
  getLocalModelSpec,
  listLocalModelSpecs,
  type LocalModelInfo,
  type LocalModelSpec,
} from "./localCatalog";

export interface ModelDownloadProgress {
  progress: number;
  downloadedBytes: number;
  totalBytes: number;
}

export interface SystemSpecs {
  cpu: string;
  memory: string;
  gpu: string;
}

export interface LocalLlamaDeps {
  getLlama?: (options?: any) => Promise<any>;
  createModelDownloader?: (options: any) => Promise<any>;
  LlamaChatSession?: any;
  /** The identity a model file must have. Tests only; the app always uses the catalog's pins. */
  pinOf?: (spec: LocalModelSpec) => ModelPin;
}

/** What a model file must be, byte for byte (localCatalog.ts). */
export interface ModelPin {
  sha256: string;
  sizeBytes: number;
}

/** True when the file at `path` is exactly the pinned file: size first (cheap), then its SHA-256. */
export async function fileMatchesPin(path: string, pin: ModelPin): Promise<boolean> {
  if (statSync(path).size !== pin.sizeBytes) return false;
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex") === pin.sha256.toLowerCase();
}

export const MODEL_INTEGRITY_FAILED = "The model file didn't match its pinned SHA-256, so it was removed and not loaded. Download it again.";

export interface LocalLlamaClientOptions {
  modelsDir?: string;
  deps?: LocalLlamaDeps;
}

export class LocalLlamaClient {
  private llama: any = null;
  private readonly mlx = new MlxRunner();
  private mlxEpoch = 0;
  private mlxReady?: Promise<void>;
  private loadedModelId: string | null = null;
  private loadedModelPath: string | null = null;
  private loadedModel: any = null;
  private loadedContext: any = null;
  private readonly defaultModelsDir?: string;
  private readonly deps?: LocalLlamaDeps;
  private readonly activeDownloads = new Map<string, { controller: AbortController; cancel?: () => Promise<void> }>();
  /** Files already proven this process, keyed by path, valued by size and mtime (re-checked when either changes). */
  private readonly verified = new Map<string, string>();

  constructor(opts?: LocalLlamaClientOptions) {
    this.defaultModelsDir = opts?.modelsDir;
    this.deps = opts?.deps;
  }

  /**
   * A model file is used only when it is exactly the pinned file (audit M-11). A file that fails is removed, so a
   * tampered or truncated download (or one left by `skipExisting`) is never parsed by llama.cpp.
   */
  private async checkFile(spec: LocalModelSpec, filePath: string): Promise<boolean> {
    const st = statSync(filePath);
    const stamp = `${st.size}:${st.mtimeMs}`;
    if (this.verified.get(filePath) === stamp) return true;
    const pin = this.deps?.pinOf?.(spec) ?? { sha256: spec.sha256, sizeBytes: spec.sizeBytes };
    if (await fileMatchesPin(filePath, pin)) {
      this.verified.set(filePath, stamp);
      return true;
    }
    this.verified.delete(filePath);
    rmSync(filePath, { force: true });
    return false;
  }

  private resolveDir(dir?: string): string {
    return dir ?? this.defaultModelsDir ?? join(process.cwd(), "models");
  }

  private async getLlamaInstance(): Promise<any> {
    if (this.llama) return this.llama;
    if (this.deps?.getLlama) {
      this.llama = await this.deps.getLlama();
      return this.llama;
    }
    const { getLlama, LlamaLogLevel } = await import("node-llama-cpp");
    this.llama = await getLlama({ logLevel: LlamaLogLevel.error });
    return this.llama;
  }

  /**
   * Return actual host CPU, RAM, and GPU/VRAM information for the local models UI.
   */
  async systemSpecs(): Promise<SystemSpecs> {
    const cpuList = cpus();
    const cores = cpuList.length || 1;
    const rawModel = cpuList[0]?.model?.replace(/\(R\)|\(TM\)|CPU|@/gi, " ").replace(/\s+/g, " ").trim();
    const cpu = rawModel ? `${rawModel} (${cores} cores)` : `${cores} cores (${platform()})`;
    const ramGb = Math.max(1, Math.round(totalmem() / (1024 * 1024 * 1024)));
    const memory = `${ramGb} GB RAM`;

    let gpu = "CPU mode (no dedicated GPU)";
    try {
      const llama = await this.getLlamaInstance();
      if (llama?.gpu) {
        const vram = typeof llama.getVramState === "function" ? await llama.getVramState().catch(() => null) : null;
        if (vram && typeof vram.total === "number" && vram.total > 0) {
          const vramGb = (vram.total / (1024 * 1024 * 1024)).toFixed(1);
          gpu = `${String(llama.gpu).toUpperCase()} (${vramGb} GB VRAM)`;
        } else {
          gpu = String(llama.gpu).toUpperCase();
        }
      }
    } catch {
      // fall back to CPU mode string
    }

    return { cpu, memory, gpu };
  }

  /**
   * List local models with their download status and resolved file path on disk.
   */
  async list(modelsDir?: string): Promise<LocalModelInfo[]> {
    const dir = this.resolveDir(modelsDir);
    const specs = listLocalModelSpecs();
    const models: LocalModelInfo[] = specs.map((spec) => {
      const filePath = join(dir, spec.filename);
      const downloaded = existsSync(filePath);
      return {
        ...spec,
        downloaded,
        filePath,
      };
    });
    if (mlxAvailable()) {
      const filePath = join(dir, MLX_MODEL.filename);
      const downloaded = mlxArtifacts.every(([name]) => existsSync(join(filePath, name)));
      models.push({ ...MLX_MODEL, sizeGb: 6.9, sizeBytes: mlxSizeBytes, downloaded, filePath });
    }
    return models;
  }

  /**
   * Download a model from Hugging Face into `modelsDir` using node-llama-cpp.
   * Reports progress percentage (0-100) via `onProgress`.
   */
  async download(
    id: string,
    modelsDirOrProgress?: string | ((info: ModelDownloadProgress) => void),
    maybeProgress?: (info: ModelDownloadProgress) => void
  ): Promise<{ ok: boolean; id: string; filePath?: string; cancelled?: boolean }> {
    const dir = typeof modelsDirOrProgress === "string" ? modelsDirOrProgress : this.resolveDir();
    const progressCb = typeof modelsDirOrProgress === "function" ? modelsDirOrProgress : maybeProgress;

    const spec = getLocalModelSpec(id);
    if (!spec && !(id === MLX_MODEL.id && mlxAvailable())) throw new Error(`Unknown model: ${id}`);
    if (this.activeDownloads.has(id)) throw new Error("This model is already downloading.");

    mkdirSync(dir, { recursive: true });
    const filePath = join(dir, spec?.filename ?? MLX_MODEL.filename);
    const controller = new AbortController();
    const entry: { controller: AbortController; cancel?: () => Promise<void> } = { controller };
    this.activeDownloads.set(id, entry);

    let lastPct = -1;
    let lastEmitAt = 0;
    const emit = (progress: number, downloadedBytes: number, totalBytes: number, force = false) => {
      if (!progressCb || controller.signal.aborted) return;
      const now = Date.now();
      if (!force && progress === lastPct && now - lastEmitAt < 250) return;
      lastPct = progress;
      lastEmitAt = now;
      progressCb({ progress, downloadedBytes, totalBytes });
    };

    const expectedBytes = spec?.sizeBytes ?? mlxSizeBytes;
    emit(0, 0, expectedBytes, true);
    try {
      if (!spec) {
        if (existsSync(filePath)) await this.verifyMlx(filePath);
        else await downloadMlx(filePath, controller.signal, fileMatchesPin, (bytes) => {
          emit(Math.min(99, Math.floor(bytes * 100 / expectedBytes)), bytes, expectedBytes);
        });
        if (controller.signal.aborted) return { ok: false, id, cancelled: true };
        emit(100, expectedBytes, expectedBytes, true);
        return { ok: true, id, filePath };
      }
      const downloaderFactory =
        this.deps?.createModelDownloader ?? (await import("node-llama-cpp")).createModelDownloader;
      const downloader = await downloaderFactory({
        modelUri: spec.uri,
        dirPath: dir,
        fileName: spec.filename,
        skipExisting: true,
        deleteTempFileOnCancel: true,
        onProgress: (status: { totalSize: number; downloadedSize: number }) => {
          const total = status.totalSize > 0 ? status.totalSize : spec.sizeBytes;
          const pct = total > 0 ? Math.min(99, Math.max(0, Math.round((status.downloadedSize / total) * 100))) : 0;
          emit(pct, status.downloadedSize, total);
        },
      });
      if (typeof downloader?.cancel === "function") {
        entry.cancel = () => downloader.cancel({ deleteTempFile: true });
      }

      if (controller.signal.aborted) {
        return { ok: false, id, cancelled: true };
      }

      await downloader.download({ signal: controller.signal });

      if (controller.signal.aborted) {
        return { ok: false, id, cancelled: true };
      }

      if (!existsSync(filePath)) {
        throw new Error(`Downloaded model file missing: ${filePath}`);
      }
      if (!(await this.checkFile(spec, filePath))) throw new Error(MODEL_INTEGRITY_FAILED);

      const finalBytes = spec.sizeBytes;
      emit(100, finalBytes, finalBytes, true);

      return { ok: true, id, filePath };
    } catch (e) {
      if (controller.signal.aborted) {
        return { ok: false, id, cancelled: true };
      }
      throw e;
    } finally {
      this.activeDownloads.delete(id);
    }
  }

  /** Cancel an in-progress model download and remove temporary files. */
  async cancelDownload(id: string): Promise<{ ok: true }> {
    const entry = this.activeDownloads.get(id);
    if (entry) {
      entry.controller.abort();
      try {
        await entry.cancel?.();
      } catch {
        // ignore cancel error
      }
    }
    return { ok: true };
  }

  private async verifyMlx(dir: string): Promise<void> {
    for (const [name, sizeBytes, sha256] of mlxArtifacts) {
      const file = join(dir, name);
      if (!existsSync(file) || !(await fileMatchesPin(file, { sizeBytes, sha256 }))) {
        throw new Error("The MLX files failed integrity verification. Remove the model and download it again.");
      }
    }
  }

  /**
   * Remove a downloaded model file and unload it if currently loaded in memory.
   */
  async remove(id: string, modelsDir?: string): Promise<{ ok: true }> {
    const dir = this.resolveDir(modelsDir);
    if (id === MLX_MODEL.id && this.activeDownloads.has(id)) throw new Error("Cancel the download before removing the model.");
    if (this.loadedModelId === id || (id === MLX_MODEL.id && this.mlxReady)) {
      await this.unload();
    }
    if (id === MLX_MODEL.id) {
      rmSync(join(dir, MLX_MODEL.filename), { recursive: true, force: true });
      return { ok: true };
    }
    const spec = getLocalModelSpec(id);
    if (spec) {
      const filePath = join(dir, spec.filename);
      if (existsSync(filePath)) {
        rmSync(filePath, { force: true });
      }
    }
    return { ok: true };
  }

  /** Alias for remove. */
  async delete(id: string, modelsDir?: string): Promise<{ ok: true }> {
    return this.remove(id, modelsDir);
  }

  /**
   * Dispose the active llama.cpp context (KV cache) on session wipe so no session tokens remain in RAM/VRAM.
   */
  async clearContext(): Promise<void> {
    this.clearMlx();
    if (this.loadedContext && !this.loadedContext.disposed) {
      try {
        await this.loadedContext.dispose();
      } catch {
        // ignore disposal error
      }
    }
    this.loadedContext = null;
  }

  /**
   * Unload the currently loaded model and context to free RAM / VRAM.
   */
  async unload(): Promise<void> {
    this.clearMlx();
    await this.unloadGguf();
  }

  private clearMlx(): void {
    this.mlxEpoch++;
    this.mlxReady = undefined;
    this.mlx.close();
    if (this.loadedModelId === MLX_MODEL.id) this.loadedModelId = null;
  }

  private async unloadGguf(): Promise<void> {
    if (this.loadedContext && !this.loadedContext.disposed) {
      try {
        await this.loadedContext.dispose();
      } catch {
        // ignore disposal error
      }
    }
    if (this.loadedModel && !this.loadedModel.disposed) {
      try {
        await this.loadedModel.dispose();
      } catch {
        // ignore disposal error
      }
    }
    this.loadedContext = null;
    this.loadedModel = null;
    this.loadedModelId = null;
    this.loadedModelPath = null;
  }

  /** Currently active loaded model id, if any. */
  getActiveModelId(): string | null {
    return this.loadedModelId;
  }

  /**
   * Run completion with the specified local model.
   * Lazily loads the model into context, applies JSON schema grammar if requested,
   * runs prompt completion via LlamaChatSession, and never throws.
   */
  async complete(
    req: LlmRequestWire,
    modelId: string,
    modelsDir?: string
  ): Promise<LlmResponse> {
    const start = Date.now();
    const latency = () => Math.max(0, Date.now() - start);

    const dir = this.resolveDir(modelsDir);
    if (modelId === MLX_MODEL.id && mlxAvailable()) {
      try {
        const path = join(dir, MLX_MODEL.filename);
        const epoch = this.mlxEpoch;
        const ready = this.mlxReady ??= this.unloadGguf().then(() => this.verifyMlx(path));
        try {
          await ready;
        } catch (error) {
          if (this.mlxReady === ready) this.mlxReady = undefined;
          throw error;
        }
        if (epoch !== this.mlxEpoch) throw new Error("The MLX turn was cancelled.");
        this.loadedModelId = modelId;
        const content = await this.mlx.complete(path, req);
        return { ok: true, content, model: modelId, latencyMs: latency() };
      } catch (error) {
        const timedOut = error instanceof Error && error.name === "TimeoutError";
        return {
          ok: false,
          error: {
            kind: timedOut ? "timeout" : "unavailable",
            retryable: timedOut,
            message: error instanceof Error ? error.message.slice(0, 300) : "The MLX model could not answer.",
          },
          latencyMs: latency(),
        };
      }
    }
    const spec = getLocalModelSpec(modelId);
    if (!spec) {
      return {
        ok: false,
        error: {
          kind: "unavailable",
          retryable: false,
          message: `Unknown local model: ${modelId}`.slice(0, 300),
        },
        latencyMs: latency(),
      };
    }

    const filePath = join(dir, spec.filename);
    if (!existsSync(filePath)) {
      return {
        ok: false,
        error: {
          kind: "unavailable",
          retryable: false,
          message: `Model "${modelId}" is not downloaded (${filePath} missing)`.slice(0, 300),
        },
        latencyMs: latency(),
      };
    }

    try {
      // Lazy load model and context, unloading previous if model changed
      if (this.loadedModelId !== modelId || !this.loadedModel || !this.loadedContext) {
        if (!(await this.checkFile(spec, filePath))) {
          return { ok: false, error: { kind: "unavailable", retryable: false, message: MODEL_INTEGRITY_FAILED }, latencyMs: latency() };
        }
        await this.unload();
        const llama = await this.getLlamaInstance();
        const model = await llama.loadModel({ modelPath: filePath });
        const context = await model.createContext({ contextSize: 4096 });
        this.loadedModel = model;
        this.loadedContext = context;
        this.loadedModelId = modelId;
        this.loadedModelPath = filePath;
      }

      const llama = await this.getLlamaInstance();
      const isTiny = /(?:^|[-_:/\s])(?:0\.5b|1b|1\.5b|2b|3b)(?:$|[-_:/\s])/i.test(modelId);
      let grammar: any = undefined;
      // For 1B and 3B models, omit strict JSON schema grammar to prevent token lockups and allow direct completions.
      if (!isTiny && req.responseSchema && Object.keys(req.responseSchema).length > 0) {
        try {
          grammar = await llama.createGrammarForJsonSchema(req.responseSchema);
        } catch (schemaErr: any) {
          return {
            ok: false,
            error: {
              kind: "bad_request",
              retryable: false,
              message: `Invalid response schema: ${schemaErr?.message ?? String(schemaErr)}`.slice(0, 300),
            },
            latencyMs: latency(),
          };
        }
      }

      // Structure messages: system messages form systemPrompt, prior non-system messages form history
      const baseSystemPrompt = req.messages
        .filter((m) => m.role === "system")
        .map((m) => m.content)
        .join("\n\n");
      const systemPrompt = modelId.startsWith("qwen3")
        ? `${baseSystemPrompt}\n/no_think`.trim()
        : baseSystemPrompt;
      const nonSystem = req.messages.filter((m) => m.role !== "system");
      const lastMsg = nonSystem[nonSystem.length - 1];
      const priorMessages = nonSystem.slice(0, -1);

      const LlamaChatSessionClass =
        this.deps?.LlamaChatSession ?? (await import("node-llama-cpp")).LlamaChatSession;

      const sequence = this.loadedContext.getSequence();
      const session = new LlamaChatSessionClass({
        contextSequence: sequence,
        systemPrompt: systemPrompt || undefined,
        autoDisposeSequence: true,
      });

      try {
        if (priorMessages.length > 0) {
          const chatHistory: any[] = [];
          if (systemPrompt) {
            chatHistory.push({ type: "system", text: systemPrompt });
          }
          for (const msg of priorMessages) {
            if (msg.role === "user") {
              chatHistory.push({ type: "user", text: msg.content });
            } else if (msg.role === "assistant") {
              chatHistory.push({ type: "model", response: [msg.content] });
            }
          }
          if (typeof session.setChatHistory === "function") {
            session.setChatHistory(chatHistory);
          }
        }

        const promptText = lastMsg ? lastMsg.content : "";
        const defaultMaxTokens = isTiny ? 512 : 1024;
        const promptOptions: any = {
          temperature: 0.2,
          repeatPenalty: { penalty: 1.15, lastTokens: 64 },
          maxTokens: req.maxTokens !== undefined ? Math.min(req.maxTokens, defaultMaxTokens) : defaultMaxTokens,
        };
        if (grammar) {
          promptOptions.grammar = grammar;
        }
        if (req.timeoutMs) {
          promptOptions.signal = AbortSignal.timeout(req.timeoutMs);
          promptOptions.stopOnAbortSignal = true;
        }

        const rawContent = await session.prompt(promptText, promptOptions);
        const contentStr = typeof rawContent === "string" ? rawContent : String(rawContent);
        const content = contentStr.replace(/<think>[\s\S]*?(?:<\/think>|$)\s*/g, "");

        return {
          ok: true,
          content,
          model: modelId,
          latencyMs: latency(),
        };
      } finally {
        if (typeof session.dispose === "function") {
          try {
            session.dispose({ disposeSequence: true });
          } catch {
            // ignore dispose error
          }
        }
      }
    } catch (err: any) {
      const isTimeout =
        err?.name === "TimeoutError" ||
        err?.name === "AbortError" ||
        (typeof err?.message === "string" && err.message.toLowerCase().includes("timeout"));
      const kind: LlmErrorKind = isTimeout ? "timeout" : "unavailable";
      const retryable = isTimeout;
      const rawMsg = err instanceof Error ? err.message : String(err);

      return {
        ok: false,
        error: {
          kind,
          retryable,
          message: rawMsg.slice(0, 300),
        },
        latencyMs: latency(),
      };
    }
  }
}

export { LocalLlamaClient as LocalLlamaManager };
