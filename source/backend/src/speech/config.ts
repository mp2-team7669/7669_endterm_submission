// @pipeline voice-input
/**
 * Voice input settings: local speech-to-text with Whisper Base (multilingual) through whisper.cpp (`whisper-cli`),
 * English only. (The local Spanish-to-English translator's pins stay here for `models pull translator`, but voice no
 * longer reaches it: goal 261202-voice-english.) Node-only (it spawns processes); the CLI imports it, never the
 * webview or the agent worker.
 *
 * Fixed: Whisper Base, whisper.cpp, automatic language detection (whisper never translates), 16 kHz mono 16-bit
 * PCM WAV. Overridable through the environment (names only):
 *   PAWS_WHISPER_BIN        whisper.cpp CLI (default `whisper-cli` on PATH)
 *   PAWS_WHISPER_THREADS    CPU threads (default min(4, cores))
 *   PAWS_WHISPER_GPU=1      allow whisper.cpp's GPU backend (default: CPU only, `-ng`)
 *   PAWS_VOICE_MAX_SECONDS  longest recording (default 30, at most 30: whisper detects the language from the first 30 s)
 *   PAWS_VOICE_TMPDIR       where recordings are written before they are deleted (default OS temp)
 *   PAWS_VOICE_INPUT        ffmpeg input device (macOS default ":0", Linux "default"; Windows: required)
 *   PAWS_FFMPEG_BIN         ffmpeg (default `ffmpeg` on PATH)
 */
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { cpus, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { VOICE_MAX_SECONDS, VOICE_SAMPLE_RATE } from "./schema";

export const WHISPER_SAMPLE_RATE = VOICE_SAMPLE_RATE;
export const DEFAULT_MAX_SECONDS = VOICE_MAX_SECONDS;
/** Whisper detects the language from the first 30 s only; a longer recording could start in English and go on in another. */
const MAX_MAX_SECONDS = 30;

/** A model file pinned by exact size and SHA-256. */
export interface PinnedFile {
  /** Relative to the model's folder. */
  path: string;
  bytes: number;
  sha256: string;
}

/**
 * The only voice model: Whisper Base, multilingual, ggml F16 (not quantised), as the whisper.cpp project publishes
 * it (huggingface.co/ggerganov/whisper.cpp, MIT, like OpenAI's weights). SHA-256 is Hugging Face's LFS object id,
 * checked after download; SHA-1 is whisper.cpp's published one. Chosen by the engineer on 2026-11-26 for size and
 * speed; docs/voice-model-comparison.md has the four-model measurements behind the choice and its risk.
 */
export const WHISPER_BASE = {
  name: "Whisper Base",
  parameters: "74 M",
  fileName: "ggml-base.bin",
  /** node-llama-cpp's downloader URI for the same file as `url`. */
  uri: "hf:ggerganov/whisper.cpp/ggml-base.bin",
  url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.bin",
  bytes: 147_951_465,
  sha256: "60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe",
  sha1: "465707469ff3a37a2b9b8d8f89f2f99de7299dac",
} as const;

/**
 * PAWS fine-tuned Whisper Base (F16, not quantized), bundled in the repo as two parts under GitHub's 100 MB file
 * limit (models/whisper/<fileName>.part0 + .part1, Git LFS). Joined next to them on first use and checked against
 * `bytes` and `sha256`; nothing is downloaded.
 */
export const WHISPER_PAWS = {
  name: "Whisper Base (PAWS fine-tuned)",
  parameters: "74 M",
  fileName: "ggml-base-paws.bin",
  parts: ["ggml-base-paws.bin.part0", "ggml-base-paws.bin.part1"],
  bytes: 147_951_482,
  sha256: "b103f43289642a67ed05ef6cbe4149f78f0e77c3db8d92b674e235e4e6982f8e",
} as const;

const bundledParts = (modelPath: string) => WHISPER_PAWS.parts.map((p) => join(dirname(modelPath), p));

/** Whether the bundled parts of the PAWS model are next to `modelPath` (an LFS pointer fails the join's checks). */
export const hasBundledWhisper = (modelPath: string): boolean => bundledParts(modelPath).every((p) => existsSync(p));

/**
 * Joins the bundled parts into `modelPath` once. Throws when the joined file isn't exactly the pinned model (it is
 * deleted); returns false when the parts aren't there.
 */
export function installBundledWhisper(modelPath: string): boolean {
  if (existsSync(modelPath)) return true;
  if (!hasBundledWhisper(modelPath)) return false;
  const tmp = `${modelPath}.joining`;
  const h = createHash("sha256");
  writeFileSync(tmp, "");
  for (const part of bundledParts(modelPath)) {
    const b = readFileSync(part);
    h.update(b);
    appendFileSync(tmp, b);
  }
  const sha = h.digest("hex");
  if (sha !== WHISPER_PAWS.sha256) {
    rmSync(tmp, { force: true });
    throw new Error(`the bundled ${WHISPER_PAWS.name} parts join to SHA-256 ${sha}, expected ${WHISPER_PAWS.sha256} (Git LFS pointers? run: git lfs pull)`);
  }
  renameSync(tmp, modelPath);
  return true;
}

/**
 * The Spanish-to-English translator: Helsinki-NLP's Opus-MT es→en (MarianMT, about 77 M parameters, Apache-2.0)
 * in Xenova's ONNX export for transformers.js, fp32, pinned to one revision. Run locally through
 * @huggingface/transformers with remote models off; never downloaded at startup. fp32, not the quantised export:
 * on an M4 the quantised one was 3× slower and changed "alice.eth" to "Alice.eth" (docs/voice-input.md).
 */
export const TRANSLATOR = {
  name: "Opus-MT es→en",
  /** The folder under the models dir, and transformers.js's model id. */
  id: "Xenova/opus-mt-es-en",
  revision: "eadfd7c658a9d8929ac3b8e996b68a68e2c7d480",
  licence: "Apache-2.0 (Helsinki-NLP/opus-mt-es-en)",
  files: [
    { path: "config.json", bytes: 1_433, sha256: "fab3a7f93185bc5aa7b419f6a1e6e74d98c8f2a506c94493d3019bf46da3478d" },
    { path: "generation_config.json", bytes: 293, sha256: "b743baabb7da4c1a2f19fe558bd6b4c0c7c3b0762fcb5ca7a48fe5a2c2219803" },
    { path: "tokenizer.json", bytes: 6_262_682, sha256: "285eb29e7155ee48851a77960797813f86a125f70d2c1a124f613f1fbd2b19c3" },
    { path: "tokenizer_config.json", bytes: 282, sha256: "e1fac15a910169d5b5ec07a13b0374273626a239b5142db10be229ca66cc52a9" },
    { path: "onnx/encoder_model.onnx", bytes: 209_938_220, sha256: "783d150761adf03de8e2574375a77832336003914395f80b50c9ad82095c7caa" },
    { path: "onnx/decoder_model_merged.onnx", bytes: 235_839_236, sha256: "6d2bb9fc704b42b8bf8e6e67ee6b4e865cab674706b29a10e5996ac135e5d625" },
  ] satisfies PinnedFile[],
} as const;

export const translatorUrl = (f: PinnedFile) => `https://huggingface.co/${TRANSLATOR.id}/resolve/${TRANSLATOR.revision}/${f.path}`;

export interface VoiceConfig {
  implementation: "whisper.cpp";
  whisperBin: string;
  modelPath: string;
  /** Where the translator's files live (<models dir>/Xenova/opus-mt-es-en). */
  translatorDir: string;
  /** The models dir itself: transformers.js's localModelPath. */
  modelsDir: string;
  language: "en";
  sampleRate: number;
  threads: number;
  gpu: boolean;
  maxSeconds: number;
  tmpDir: string;
  ffmpegBin: string;
  /** ffmpeg input device; null means the platform default (or "must be set" on Windows). */
  input: string | null;
}

/** Resolves a locally installed whisper-cli binary under models/whisper/ before falling back to PATH. */
export function resolveWhisperBin(modelsDir: string, platform: NodeJS.Platform = process.platform): string {
  const exe = platform === "win32" ? "whisper-cli.exe" : "whisper-cli";
  for (const candidate of [join(modelsDir, "whisper", "bin", exe), join(modelsDir, "whisper", exe)]) {
    if (existsSync(candidate)) return candidate;
  }
  return "whisper-cli";
}

export function voiceConfig(modelsDir: string, env: NodeJS.ProcessEnv = process.env): VoiceConfig {
  const max = Number(env.PAWS_VOICE_MAX_SECONDS ?? DEFAULT_MAX_SECONDS);
  const threads = Number(env.PAWS_WHISPER_THREADS ?? Math.min(4, cpus().length));
  const pawsModelPath = join(modelsDir, "whisper", WHISPER_PAWS.fileName);
  const baseModelPath = join(modelsDir, "whisper", WHISPER_BASE.fileName);
  return {
    implementation: "whisper.cpp",
    whisperBin: env.PAWS_WHISPER_BIN || resolveWhisperBin(modelsDir),
    modelPath: existsSync(pawsModelPath) || hasBundledWhisper(pawsModelPath) ? pawsModelPath : baseModelPath,
    translatorDir: join(modelsDir, ...TRANSLATOR.id.split("/")),
    modelsDir,
    language: "en",
    sampleRate: WHISPER_SAMPLE_RATE,
    threads: Number.isInteger(threads) && threads > 0 ? threads : 4,
    gpu: env.PAWS_WHISPER_GPU === "1",
    maxSeconds: Number.isFinite(max) && max > 0 ? Math.min(max, MAX_MAX_SECONDS) : DEFAULT_MAX_SECONDS,
    tmpDir: env.PAWS_VOICE_TMPDIR || tmpdir(),
    ffmpegBin: env.PAWS_FFMPEG_BIN || "ffmpeg",
    input: env.PAWS_VOICE_INPUT || null,
  };
}

/**
 * The only voice language: English, as heard. Whisper still runs with `-l auto` so that its language guess can refuse
 * everything else (`-l en` would decode any speech as English and remove that signal); when it hears English it
 * decodes exactly as `-l en` would. Spanish is refused like any other language (goal 261202-voice-english).
 * DECISION(voice-hindi): Hindi is out of scope for voice input: Whisper Base can't transcribe it (CER 106% in
 * docs/voice-model-comparison.md) and the intent classifier can't read Devanagari.
 */
export const VOICE_LANGUAGES = { en: "English" } as const;
export type VoiceLanguage = keyof typeof VOICE_LANGUAGES;
export const isVoiceLanguage = (code: string | null): code is VoiceLanguage => code !== null && Object.hasOwn(VOICE_LANGUAGES, code);

/**
 * Below this, whisper's language guess is too uncertain to use: the user records again. DECISION(voice-english-threshold):
 * 0.7 from synthetic `say` voices (2026-12-02): English in US, Indian, UK and Australian voices 0.85–0.99; Hinglish in
 * an Indian-English voice 0.52, transcribed with a wrong amount. No real human recordings yet.
 */
export const MIN_LANGUAGE_PROBABILITY = 0.7;

/** "en" -> "English"; any other code by its English name when Intl knows it ("es" -> "Spanish"). */
export function languageName(code: string | null): string {
  if (!code) return "unknown";
  if (isVoiceLanguage(code)) return VOICE_LANGUAGES[code];
  try {
    return new Intl.DisplayNames(["en"], { type: "language" }).of(code) ?? code;
  } catch {
    return code;
  }
}
