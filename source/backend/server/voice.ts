// @pipeline voice-input
/**
 * The bridge's voice methods for the desktop app (bridge.ts: voice.transcribe, voice.review). The webview records
 * and sends a 16 kHz mono WAV; this file checks it, runs the same code as the terminal's /voice (Whisper Base via
 * whisper.cpp, the English-only language check, the secret check, the shared review), and returns a
 * VoiceResult (src/speech/schema.ts). It only produces text for the user to review: nothing here sends a message,
 * prepares or signs anything. The chat sends the reviewed English through its normal path.
 *
 * Privacy: the recording is written to a fresh 0700 temp folder (mode 0600) and deleted before this returns,
 * whatever happens; transcripts are returned to the webview, never logged. A transcript that looks like a recovery
 * phrase or key is discarded and never returned. Errors are fixed messages per cause, without file paths.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clean } from "../cli/harness/render";
import { SpeechError } from "../src/speech/audio";
import type { VoiceConfig } from "../src/speech/config";
import { languageProblem, looksSecret, reviewTranscript, summaryRows, VOICE_WARNING, type Review } from "../src/speech/review";
import { VOICE_MAX_SECONDS, VOICE_MAX_WAV_BYTES, VoiceLanguage, type VoiceResult } from "../src/speech/schema";
import { transcribe, type TranscriptionResult } from "../src/speech/transcriber";
import { loadTranslator, type Translator } from "../src/speech/translate";
import { logger } from "../src/utils/logger";

export interface VoiceDeps {
  transcribe?: (wav: string, cfg: VoiceConfig) => Promise<TranscriptionResult>;
  translator?: (cfg: VoiceConfig) => Promise<Translator>;
}

/** The longest edited text voice.review takes (the intent layer classifies at most 2,000 characters). */
const MAX_TEXT = 2_000;

const WHISPER_MISSING_MSG =
  process.platform === "win32"
    ? "whisper.cpp is not installed on this computer. Extract whisper-bin-x64.zip into models/whisper/bin, add whisper-cli.exe to PATH, or set PAWS_WHISPER_BIN."
    : process.platform === "darwin"
      ? "whisper.cpp is not installed on this computer (macOS: brew install whisper-cpp)."
      : "whisper.cpp is not installed on this computer (install whisper-cli on PATH or set PAWS_WHISPER_BIN).";

const FFMPEG_MISSING_MSG =
  process.platform === "win32"
    ? "ffmpeg is not installed on this computer (install with: winget install Gyan.FFmpeg)."
    : "ffmpeg is not installed on this computer.";

/** What the app is told for each failure: fixed text, never a path or a tool's own output. */
const MESSAGES: Readonly<Record<SpeechError["code"], string>> = {
  ffmpeg_missing: FFMPEG_MISSING_MSG,
  whisper_missing: WHISPER_MISSING_MSG,
  model_missing: "The Whisper Base model is not installed. Get it once with: pnpm harness models pull whisper",
  translator_missing: "The Spanish translator is not installed. Get it once with: pnpm harness models pull translator",
  translation_failed: "The translation failed. Try again, or type your message.",
  mic_denied: "Microphone access was denied.",
  mic_missing: "No microphone was found.",
  mic_unconfigured: "No microphone is configured.",
  recording_failed: "The recording failed. Try again.",
  invalid_audio: "The recording is not usable audio. Try again.",
  too_short: "The recording is too short. Speak for at least a second.",
  silent: "The recording is silent. Check the microphone and its input level, then try again.",
  whisper_failed: "Transcription failed. Try again.",
  timeout: "Transcription took too long and was stopped.",
};

const fail = (e: SpeechError): Error => new Error(MESSAGES[e.code]);

/** The webview's base64 WAV, checked before decoding: a string, at most VOICE_MAX_WAV_BYTES, valid base64. */
export function decodeWav(wav: unknown): Buffer {
  if (typeof wav !== "string" || wav.length === 0 || wav.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(wav)) throw new Error("'wav' must be a base64 WAV recording.");
  if ((wav.length / 4) * 3 > VOICE_MAX_WAV_BYTES + 2) throw new Error(`The recording is too long (at most ${VOICE_MAX_SECONDS} s).`);
  return Buffer.from(wav, "base64");
}

/** voice.transcribe: the recording → Whisper Base → English-only language and secret checks → the review. */
export async function transcribeRecording(wav: unknown, cfg: VoiceConfig, deps: VoiceDeps = {}): Promise<VoiceResult> {
  const audio = decodeWav(wav);
  const dir = mkdtempSync(join(cfg.tmpDir, "paws-voice-")); // 0700
  try {
    const file = join(dir, "take.wav");
    writeFileSync(file, audio, { mode: 0o600 });
    const t = await (deps.transcribe ?? transcribe)(file, cfg); // checks the model and the WAV format itself
    if (t.status === "error") {
      // The page gets the fixed text; the detail (a path or whisper-cli's complaint, never the audio or its words) goes to the log.
      logger.warn("voice transcription failed", { code: t.error?.code, detail: t.error?.message?.slice(0, 300) });
      throw new Error(MESSAGES[t.error?.code ?? "whisper_failed"]);
    }
    if (t.status === "empty") return { status: "refused", reason: "empty", message: "Nothing was heard in that recording." };
    return await review(clean(t.text).trim(), t, cfg, deps);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** voice.review: the user's edit of their own words, reviewed again like typed text (an edit sent as Spanish is refused). */
export async function reviewEdited(text: unknown, language: unknown, cfg: VoiceConfig, deps: VoiceDeps = {}): Promise<VoiceResult> {
  if (typeof text !== "string" || !text.trim()) throw new Error("'text' must be the edited transcript.");
  if (text.length > MAX_TEXT) throw new Error(`The text is too long (at most ${MAX_TEXT} characters).`);
  const lang = VoiceLanguage.safeParse(language);
  if (!lang.success) throw new Error("'language' must be en or es.");
  return review(clean(text).trim(), { language: lang.data, languageProbability: 1 }, cfg, deps);
}

async function review(text: string, heard: Pick<TranscriptionResult, "language" | "languageProbability"> & Partial<TranscriptionResult>, cfg: VoiceConfig, deps: VoiceDeps): Promise<VoiceResult> {
  if (looksSecret(text)) return { status: "refused", reason: "secret", message: "That looked like a recovery phrase or private key. It was discarded and not shown. Never say or type it into chat." };
  const problem = languageProblem(heard);
  const language = VoiceLanguage.safeParse(heard.language);
  if (problem || !language.success) return { status: "refused", reason: "language", message: problem ?? "Voice input understands English only." };
  let r: Review;
  try {
    r = await reviewTranscript(text, language.data, () => (deps.translator ?? loadTranslator)(cfg));
  } catch (e) {
    if (e instanceof SpeechError) throw fail(e);
    throw e;
  }
  const h = r.highlights;
  const edited = heard.audioDurationMs === undefined;
  return {
    status: "review",
    language: language.data,
    languageProbability: edited ? null : heard.languageProbability,
    original: h.text,
    english: r.translation ? r.translation.english : h.text,
    problems: r.translation?.problems ?? [],
    intent: h.intent,
    financial: h.financial,
    spans: h.spans.map(({ start, end, kind, label }) => ({ start, end, kind, label })),
    rows: summaryRows(h).map(({ label, text: value }) => ({ label, text: value })),
    warning: h.financial ? VOICE_WARNING : null,
    audioMs: heard.audioDurationMs ?? null,
    transcriptionMs: heard.transcriptionTimeMs ?? null,
    translationMs: r.translation?.translationMs ?? null,
  };
}
