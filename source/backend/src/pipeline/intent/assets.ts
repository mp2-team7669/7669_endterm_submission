/**
 * Where the intent model's files come from. Node (tests, CLI) reads backend/assets/ from disk;
 * the agent worker fetches /agent-assets (Vite copies backend/assets/** there). Nothing is ever
 * downloaded from the network: a URL source must point at the app's own assets.
 * Tests can pass any AssetSource, e.g. an in-memory one.
 *
 * Names are relative to the assets root: "config/heads.json", "models/encoder.onnx".
 */

export interface AssetSource {
  /** Human-readable origin, for error messages. */
  readonly label: string;
  json(name: string): Promise<unknown>;
  bytes(name: string): Promise<Uint8Array>;
}

/** backend/assets/ on disk (Node only). */
export function nodeAssetSource(dir?: string): AssetSource {
  const rootUrl = new URL("../../../assets/", import.meta.url);
  const read = async (name: string) => {
    const [{ readFile }, { join }, { fileURLToPath }] = await Promise.all([
      import("node:fs/promises"),
      import("node:path"),
      import("node:url"),
    ]);
    return readFile(join(dir ?? fileURLToPath(rootUrl), name));
  };
  return {
    label: dir ?? "backend/assets",
    async json(name) {
      return JSON.parse((await read(name)).toString("utf8")) as unknown;
    },
    async bytes(name) {
      return new Uint8Array(await read(name));
    },
  };
}

/** The app's bundled assets over fetch (the agent worker): base like "/agent-assets". */
export function urlAssetSource(base: string, fetchFn: typeof fetch = fetch): AssetSource {
  const url = (name: string) => `${base.replace(/\/$/, "")}/${name}`;
  const get = async (name: string) => {
    const res = await fetchFn(url(name));
    if (!res.ok) throw new Error(`intent asset ${name}: HTTP ${res.status}`);
    return res;
  };
  return {
    label: base,
    async json(name) {
      return (await (await get(name)).json()) as unknown;
    },
    async bytes(name) {
      return new Uint8Array(await (await get(name)).arrayBuffer());
    },
  };
}

/**
 * The same source, with the JSON files in `shared` read and parsed once (several callers read them: the tokenizer by
 * the intent model and by the app's word lists). Each caller gets its own copy, so none can change another's; a
 * failed read is not kept. Other files, and every binary file (the ONNX models), pass through unchanged.
 */
export function onceJson(source: AssetSource, shared: readonly string[]): AssetSource {
  const cache = new Map<string, Promise<unknown>>();
  return {
    label: source.label,
    json(name) {
      if (!shared.includes(name)) return source.json(name);
      let p = cache.get(name);
      if (!p) {
        const started = source.json(name);
        p = started;
        cache.set(name, started);
        started.catch(() => {
          if (cache.get(name) === started) cache.delete(name);
        });
      }
      return p.then((v) => structuredClone(v));
    },
    bytes: (name) => source.bytes(name),
  };
}

export const ASSET_FILES = {
  encoder: "models/encoder.onnx",
  tokenizer: "models/tokenizer.json",
  tokenizerConfig: "models/tokenizer_config.json",
  encoderInfo: "config/encoder.json",
  heads: "config/heads.json",
  lexical: "config/lexical.json",
  decision: "config/decision_config.json",
  /** Labels no longer predicted (decision.ts dropLabels); not part of the parity-hashed export. */
  dropped: "config/dropped_intents.json",
  /** The preference classifier (pipeline/prefs), not the intent model. */
  prefModel: "config/pref_svm.json",
  /** The chat-intent classifier (pnl / price_alert / conditional_trade / none), same format as prefModel. */
  chatModel: "config/chat_svm.json",
} as const;
