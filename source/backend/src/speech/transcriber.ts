// @pipeline voice-input
/**
 * Speech-to-text with Whisper Base through whisper.cpp's `whisper-cli`, on this computer only.
 * It returns text and the detected language; it never interprets, authorises or acts on anything.
 *
 *   whisper-cli -m <ggml-base.bin> -f <16 kHz mono wav> -l auto -oj -of <tmp> -nt -t <n> [-ng]
 *
 * `-l auto` detects the language (whisper-cli's default is English); without `-tr` nothing is
 * translated by whisper: the original words come back (Spanish is translated afterwards, separately, by
 * translate.ts, so the user can review what they said). The detected language comes from the JSON
 * (`result.language`), its probability from whisper-cli's log line "auto-detected language: xx (p = …)".
 * The JSON file is deleted at once; nothing is logged.
 */
import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { z } from "zod";
import { checkWav, firstLine, isMissing, runProcess, SpeechError, type Run } from "./audio";
import { installBundledWhisper, WHISPER_BASE, WHISPER_PAWS, type VoiceConfig } from "./config";

export interface TranscriptionResult {
  status: "success" | "empty" | "error";
  /** Trimmed transcript, in the language spoken. Empty unless status is "success". */
  text: string;
  /** ISO 639-1 code from whisper (e.g. "hi"), or null. */
  language: string | null;
  /** whisper's language-detection probability, or null when it wasn't printed. */
  languageProbability: number | null;
  audioDurationMs: number;
  transcriptionTimeMs: number;
  error?: { code: SpeechError["code"]; message: string };
}

/** whisper-cli's `-oj` output (the parts used here and by scripts/voice-benchmark.ts). */
export const WhisperJson = z.object({
  result: z.object({ language: z.string() }).optional(),
  transcription: z.array(z.object({ text: z.string() })),
});

/** whisper's markers for non-speech: [BLANK_AUDIO], [MUSIC], (silence), [ Silence ], … */
const NON_SPEECH = /\[\s*(?:blank_audio|music|noise|sound|silence|inaudible)[^\]]*\]|\(\s*(?:silence|music|noise|inaudible)[^)]*\)/gi;

function whisperMissingHint(bin: string): string {
  if (process.platform === "win32") {
    return `whisper.cpp is not installed ("${bin}" not found). Extract whisper-bin-x64.zip from github.com/ggml-org/whisper.cpp/releases into models/whisper/bin, add whisper-cli.exe to PATH, or set PAWS_WHISPER_BIN.`;
  }
  return `whisper.cpp is not installed ("${bin}" not found). Install it with: brew install whisper-cpp (or build whisper.cpp and set PAWS_WHISPER_BIN).`;
}

export function cleanTranscript(segments: readonly string[]): string {
  return segments.join(" ").replace(NON_SPEECH, " ").replace(/\s+/g, " ").trim();
}

export function whisperArgs(cfg: Pick<VoiceConfig, "modelPath" | "threads" | "gpu">, wav: string, outBase: string): string[] {
  return ["-m", cfg.modelPath, "-f", wav, "-l", "en", "-oj", "-of", outBase, "-nt", "-t", String(cfg.threads), ...(cfg.gpu ? [] : ["-ng"])];
}

/**
 * The model file is there and is the expected Whisper: exactly its published size (a truncated download or another
 * model fails here). The bundled PAWS model is first joined from its parts, checked against its SHA-256.
 */
export function checkModel(cfg: Pick<VoiceConfig, "modelPath">): void {
  const isPaws = cfg.modelPath.endsWith(WHISPER_PAWS.fileName);
  const m = isPaws ? WHISPER_PAWS : WHISPER_BASE;
  const pull = "pnpm harness models pull whisper";
  if (isPaws) {
    try {
      installBundledWhisper(cfg.modelPath);
    } catch (e) {
      throw new SpeechError("model_missing", e instanceof Error ? e.message : String(e));
    }
  }
  if (!existsSync(cfg.modelPath)) {
    throw new SpeechError("model_missing", `The ${m.name} model is not installed (${cfg.modelPath}). Get it once with: ${pull} (about ${Math.round(m.bytes / 2 ** 20)} MiB).`);
  }
  const bytes = statSync(cfg.modelPath).size;
  if (bytes !== m.bytes) {
    throw new SpeechError("model_missing", `${cfg.modelPath} is not ${m.name} (${bytes.toLocaleString("en")} bytes, expected ${m.bytes.toLocaleString("en")}: a broken download or another model?). Delete it and run: ${pull}`);
  }
}

export async function transcribe(
  wav: string,
  cfg: Pick<VoiceConfig, "whisperBin" | "modelPath" | "threads" | "gpu">,
  deps: { run?: Run; now?: () => number } = {},
): Promise<TranscriptionResult> {
  const now = deps.now ?? Date.now;
  const outBase = `${wav}.whisper`;
  let audioDurationMs = 0;
  const failed = (e: SpeechError, ms = 0): TranscriptionResult => ({
    status: "error",
    text: "",
    language: null,
    languageProbability: null,
    audioDurationMs,
    transcriptionTimeMs: ms,
    error: { code: e.code, message: e.message },
  });
  try {
    checkModel(cfg);
    audioDurationMs = checkWav(wav).durationMs;
  } catch (e) {
    if (e instanceof SpeechError) return failed(e);
    throw e;
  }
  const t0 = now();
  try {
    let r;
    try {
      r = await (deps.run ?? runProcess)(cfg.whisperBin, whisperArgs(cfg, wav, outBase), { timeoutMs: Math.max(120_000, audioDurationMs * 20) });
    } catch (e) {
      if (isMissing(e)) return failed(new SpeechError("whisper_missing", whisperMissingHint(cfg.whisperBin)));
      throw e;
    }
    const ms = now() - t0;
    if (r.code === null) return failed(new SpeechError("timeout", "Transcription took too long and was stopped."), ms);
    if (r.code !== 0 || !existsSync(`${outBase}.json`)) {
      return failed(new SpeechError("whisper_failed", `whisper.cpp failed${r.stderr ? `: ${firstLine(r.stderr)}` : "."}`), ms);
    }
    let json: unknown = null;
    try {
      json = JSON.parse(readFileSync(`${outBase}.json`, "utf8"));
    } catch {
      // unreadable: reported as an unexpected format below
    }
    const parsed = WhisperJson.safeParse(json);
    if (!parsed.success) return failed(new SpeechError("whisper_failed", "whisper.cpp returned output in an unexpected format."), ms);
    const p = /auto-detected language:\s*([a-z]{2,3})\s*\(p\s*=\s*([0-9.]+)\)/i.exec(r.stderr);
    const text = cleanTranscript(parsed.data.transcription.map((s) => s.text));
    return {
      status: text ? "success" : "empty",
      text,
      language: parsed.data.result?.language ?? p?.[1] ?? null,
      languageProbability: p ? Number(p[2]) : null,
      audioDurationMs,
      transcriptionTimeMs: ms,
    };
  } finally {
    rmSync(`${outBase}.json`, { force: true });
  }
}
