// @pipeline voice-input
/**
 * Audio for whisper.cpp: it reads 16 kHz, mono, 16-bit PCM WAV. A microphone (or a file) rarely
 * gives exactly that, so everything goes through ffmpeg to that format, and the result is checked
 * here before transcription: format, length, and whether it holds anything louder than silence.
 */
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { WHISPER_SAMPLE_RATE } from "./config";

/** Shortest recording worth transcribing; Whisper invents text for fragments of noise. */
export const MIN_DURATION_MS = 500;
/** RMS of 16-bit samples below this is treated as silence (about -50 dBFS). */
export const SILENCE_RMS = 100;

/** Runs a program to completion. Injected in tests; nothing here touches a shell. */
export type Run = (cmd: string, args: readonly string[], opts?: { timeoutMs?: number }) => Promise<{ code: number | null; stdout: string; stderr: string }>;

export class SpeechError extends Error {
  override name = "SpeechError";
  constructor(
    readonly code:
      | "ffmpeg_missing"
      | "whisper_missing"
      | "model_missing"
      | "mic_denied"
      | "mic_missing"
      | "mic_unconfigured"
      | "recording_failed"
      | "invalid_audio"
      | "too_short"
      | "silent"
      | "whisper_failed"
      | "timeout"
      | "translator_missing"
      | "translation_failed",
    message: string,
  ) {
    super(message);
  }
}

export const runProcess: Run = (cmd, args, opts = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    let timedOut = false;
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          child.kill("SIGKILL");
        }, opts.timeoutMs)
      : undefined;
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code: timedOut || signal === "SIGKILL" ? null : code, stdout, stderr });
    });
  });

export interface WavInfo {
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  durationMs: number;
  /** Root mean square of the samples (16-bit scale). */
  rms: number;
}

/** Reads a PCM WAV header and its samples' loudness. Throws invalid_audio for anything else. */
export function parseWav(buf: Buffer): WavInfo {
  const bad = (why: string) => new SpeechError("invalid_audio", `The recording is not usable audio (${why}).`);
  if (buf.length < 44 || buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") throw bad("not a WAV file");
  let off = 12;
  let fmt: { format: number; channels: number; sampleRate: number; bits: number } | null = null;
  let data: { start: number; size: number } | null = null;
  while (off + 8 <= buf.length) {
    const id = buf.toString("ascii", off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    const body = off + 8;
    if (id === "fmt " && size >= 16) {
      fmt = { format: buf.readUInt16LE(body), channels: buf.readUInt16LE(body + 2), sampleRate: buf.readUInt32LE(body + 4), bits: buf.readUInt16LE(body + 14) };
    } else if (id === "data") {
      // ffmpeg writing to a pipe may leave the size unset (0 or 0xFFFFFFFF): take what is there.
      data = { start: body, size: size === 0 || body + size > buf.length ? buf.length - body : size };
      break;
    }
    off = body + size + (size % 2);
  }
  if (!fmt || !data) throw bad("no format or data chunk");
  if (fmt.format !== 1) throw bad("not PCM");
  const bytesPerSample = fmt.bits / 8;
  const frames = Math.floor(data.size / (bytesPerSample * fmt.channels));
  let sum = 0;
  let n = 0;
  if (fmt.bits === 16) {
    for (let i = data.start; i + 1 < data.start + data.size; i += 2) {
      const s = buf.readInt16LE(i);
      sum += s * s;
      n++;
    }
  }
  return {
    sampleRate: fmt.sampleRate,
    channels: fmt.channels,
    bitsPerSample: fmt.bits,
    durationMs: fmt.sampleRate ? Math.round((frames / fmt.sampleRate) * 1000) : 0,
    rms: n ? Math.sqrt(sum / n) : 0,
  };
}

/** The checks before transcription: whisper.cpp's format, long enough, not silent. */
export function checkWav(path: string): WavInfo {
  const info = parseWav(readFileSync(path));
  if (info.sampleRate !== WHISPER_SAMPLE_RATE || info.channels !== 1 || info.bitsPerSample !== 16) {
    throw new SpeechError("invalid_audio", `The recording is ${info.sampleRate} Hz, ${info.channels} channel(s), ${info.bitsPerSample}-bit; whisper.cpp needs 16 kHz mono 16-bit.`);
  }
  if (info.durationMs < MIN_DURATION_MS) throw new SpeechError("too_short", "The recording is too short to transcribe. Speak for at least a second.");
  if (info.rms < SILENCE_RMS) throw new SpeechError("silent", "The recording is silent. Check the microphone (and its input level), then try again.");
  return info;
}

/** The ffmpeg arguments that turn any audio input into whisper.cpp's format. */
export const WHISPER_FORMAT_ARGS = ["-ac", "1", "-ar", String(WHISPER_SAMPLE_RATE), "-c:a", "pcm_s16le", "-f", "wav"] as const;

/** Converts an audio file (any format ffmpeg reads) to 16 kHz mono 16-bit WAV. */
export async function convertToWhisperWav(ffmpegBin: string, input: string, output: string, run: Run = runProcess): Promise<void> {
  let r;
  try {
    r = await run(ffmpegBin, ["-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-i", input, ...WHISPER_FORMAT_ARGS, output], { timeoutMs: 60_000 });
  } catch (e) {
    if (isMissing(e)) throw new SpeechError("ffmpeg_missing", "ffmpeg is not installed (brew install ffmpeg / apt install ffmpeg).");
    throw e;
  }
  if (r.code !== 0) throw new SpeechError("invalid_audio", `ffmpeg could not read that audio${r.stderr ? `: ${firstLine(r.stderr)}` : "."}`);
}

export const isMissing = (e: unknown): boolean => e instanceof Error && "code" in e && e.code === "ENOENT";
export const firstLine = (s: string): string => (s.trim().split("\n").pop() ?? "").slice(0, 200);
