// @pipeline voice-input
/**
 * Microphone recording with ffmpeg (already a PAWS prerequisite; no audio library added). ffmpeg
 * writes straight to whisper.cpp's format (16 kHz mono 16-bit WAV) and stops at the time limit.
 *
 *   macOS    -f avfoundation -i ":0"         (first audio device; PAWS_VOICE_INPUT=":1" picks another)
 *   Linux    -f pulse -i default              (PAWS_VOICE_INPUT names another PulseAudio source)
 *   Windows  -f dshow -i "audio=<device>"     (PAWS_VOICE_INPUT is required: there is no default)
 *
 * Stop = "q" on ffmpeg's stdin, so it finishes the WAV header. Cancel = kill; the caller deletes
 * the folder the file is in. On macOS a terminal without microphone permission gets silence rather
 * than an error, which checkWav() reports as "silent".
 */
import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { SpeechError, WHISPER_FORMAT_ARGS, firstLine } from "./audio";
import type { VoiceConfig } from "./config";

export type Spawn = (cmd: string, args: readonly string[]) => ChildProcess;

export interface RecordingResult {
  path: string;
  elapsedMs: number;
  /** ffmpeg stopped at the time limit before the user did. */
  reachedLimit: boolean;
}

export interface Recording {
  readonly path: string;
  /** Stops and waits until the file is complete. Throws a SpeechError when recording failed. */
  stop(): Promise<RecordingResult>;
  /** Stops at once; the file is incomplete and must be discarded. */
  cancel(): void;
}

/** ffmpeg's input arguments for this platform's microphone. */
export function inputArgs(platform: NodeJS.Platform, input: string | null): string[] {
  if (platform === "darwin") return ["-f", "avfoundation", "-i", input ?? ":0"];
  if (platform === "win32") {
    if (!input) {
      throw new SpeechError(
        "mic_unconfigured",
        'On Windows, set PAWS_VOICE_INPUT to your microphone\'s name (list them with: ffmpeg -list_devices true -f dshow -i dummy).',
      );
    }
    return ["-f", "dshow", "-i", `audio=${input}`];
  }
  return ["-f", "pulse", "-i", input ?? "default"];
}

export function recordArgs(cfg: Pick<VoiceConfig, "maxSeconds" | "input">, out: string, platform: NodeJS.Platform): string[] {
  return ["-hide_banner", "-loglevel", "error", "-y", ...inputArgs(platform, cfg.input), "-t", String(cfg.maxSeconds), ...WHISPER_FORMAT_ARGS, out];
}

/** Maps ffmpeg's complaint to something a user can act on. */
export function recordingError(stderr: string): SpeechError {
  if (/not authori[sz]ed|permission denied|operation not permitted|access denied/i.test(stderr)) {
    const where =
      process.platform === "win32"
        ? "Windows Settings → Privacy & security → Microphone"
        : "macOS: System Settings → Privacy & Security → Microphone";
    return new SpeechError("mic_denied", `Microphone access was denied. Allow your terminal to use the microphone (${where}), then try again.`);
  }
  if (/could not find|no such (device|file)|not found|invalid (audio )?device|cannot open audio device|connection refused|error opening input/i.test(stderr)) {
    return new SpeechError("mic_missing", `No microphone could be opened${stderr ? ` (${firstLine(stderr)})` : ""}. Connect one, or set PAWS_VOICE_INPUT to the right device.`);
  }
  return new SpeechError("recording_failed", `Recording failed${stderr ? `: ${firstLine(stderr)}` : "."}`);
}

export function startRecording(
  cfg: Pick<VoiceConfig, "ffmpegBin" | "maxSeconds" | "input">,
  out: string,
  deps: { spawn?: Spawn; platform?: NodeJS.Platform; now?: () => number } = {},
): Recording {
  const now = deps.now ?? Date.now;
  const args = recordArgs(cfg, out, deps.platform ?? process.platform); // throws mic_unconfigured before anything starts
  const child = (deps.spawn ?? ((c, a) => nodeSpawn(c, a, { stdio: ["pipe", "ignore", "pipe"] })))(cfg.ffmpegBin, args);
  const started = now();
  let stderr = "";
  child.stderr?.on("data", (d: Buffer) => (stderr += d.toString()));
  let cancelled = false;
  const exited = new Promise<number | null>((resolve, reject) => {
    child.on("error", (e: NodeJS.ErrnoException) =>
      reject(
        e.code === "ENOENT"
          ? new SpeechError(
              "ffmpeg_missing",
              process.platform === "win32"
                ? "ffmpeg is not installed (winget install Gyan.FFmpeg); it records the microphone."
                : "ffmpeg is not installed (brew install ffmpeg / apt install ffmpeg); it records the microphone.",
            )
          : e,
      ),
    );
    child.on("close", (code) => resolve(code));
  });
  exited.catch(() => {}); // surfaced by stop()

  return {
    path: out,
    async stop() {
      if (child.exitCode === null && child.signalCode === null) {
        child.stdin?.write("q");
        child.stdin?.end();
      }
      const kill = setTimeout(() => child.kill("SIGKILL"), 5_000);
      try {
        const code = await exited;
        if (cancelled) throw new SpeechError("recording_failed", "The recording was cancelled.");
        if (code !== 0 && code !== 255) throw recordingError(stderr); // 255: ffmpeg's exit after "q" on some builds
        const elapsedMs = now() - started;
        return { path: out, elapsedMs, reachedLimit: elapsedMs >= cfg.maxSeconds * 1000 - 250 };
      } finally {
        clearTimeout(kill);
      }
    },
    cancel() {
      cancelled = true;
      child.kill("SIGKILL");
    },
  };
}
