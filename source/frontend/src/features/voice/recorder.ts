// @pipeline voice-input
/**
 * The microphone, for the chat's voice input: getUserMedia → MediaRecorder → (on stop) a 16 kHz mono WAV.
 * Framework-free (the hook only subscribes), with the browser APIs passed in, so every state is testable in Node.
 *
 * States: idle → requesting (the permission prompt, if any) → recording → stopping → idle, or one of
 * denied / unsupported / no-device / busy / error with a message. One session at a time: start() does nothing
 * while a request or a recording is under way. Every track is stopped when a recording ends, is cancelled or
 * fails, and on release() (unmount). A late getUserMedia answer after a cancel is stopped at once.
 *
 * Permission: the browser or the OS decides whether a prompt appears (none when already granted or denied). Where
 * the Permissions API reports "denied", start() says so without asking again. In the Tauri app, the webview grants
 * the page's request itself (wry, no handler set) and the OS asks once: macOS shows its own microphone dialog
 * (needs NSMicrophoneUsageDescription, src-tauri/Info.plist); Windows' WebView2 shows its prompt.
 */
import { VOICE_MAX_SECONDS } from "@paws/core/voice";

export type RecorderProblem = "denied" | "unsupported" | "no-device" | "busy" | "error";
export type RecorderState =
  | { kind: "idle" }
  | { kind: "requesting" }
  | { kind: "recording"; startedAt: number }
  | { kind: "stopping" }
  | { kind: RecorderProblem; message: string };

type Track = { stop(): void };
type Stream = { getTracks(): Track[] };
type Recorder = {
  start(): void;
  stop(): void;
  /** "inactive" once stopped (MediaRecorder.state). */
  readonly state: string;
  /** Wires the data and stop callbacks (MediaRecorder's ondataavailable / onstop). */
  listen(onData: (data: Blob) => void, onStop: () => void): void;
};

export interface RecorderEnv {
  /** navigator.mediaDevices.getUserMedia, or undefined where there is none. */
  getUserMedia?: (constraints: { audio: MediaTrackConstraints }) => Promise<Stream>;
  /** The MediaRecorder constructor, or undefined. */
  createRecorder?: (stream: Stream) => Recorder;
  /** window.isSecureContext: getUserMedia needs it. */
  secure: boolean;
  /** "granted" / "denied" / "prompt" from the Permissions API, or null where it can't tell. */
  permission: () => Promise<PermissionState | null>;
  /** Blob → 16 kHz mono WAV (wav.ts toWav). */
  toWav: (blob: Blob) => Promise<Uint8Array>;
  /** Where to send people to re-allow the microphone (browser vs app, by OS). */
  where: "browser" | "macos-app" | "windows-app" | "app";
  now: () => number;
  setTimer: (fn: () => void, ms: number) => unknown;
  clearTimer: (t: unknown) => void;
}

const ALLOW: Readonly<Record<RecorderEnv["where"], string>> = {
  browser: "Allow the microphone for this page in your browser's site settings, then try again.",
  "macos-app": "Allow PAWS in System Settings → Privacy & Security → Microphone, then try again.",
  "windows-app": "Allow microphone access in Windows Settings → Privacy & security → Microphone, then try again.",
  app: "Allow PAWS to use the microphone in your system settings, then try again.",
};
export const messages = (where: RecorderEnv["where"]) => ({
  denied: `Microphone access is blocked. ${ALLOW[where]}`,
  unsupported: "Microphone recording is not supported in this environment.",
  "no-device": "No microphone was found.",
  busy: "Your microphone may be in use by another application.",
  error: "Unable to start recording. Please try again.",
});

/** A getUserMedia / MediaRecorder failure, by its DOMException name. */
export function problemOf(e: unknown): Exclude<RecorderProblem, "unsupported"> {
  const name = typeof e === "object" && e !== null && "name" in e ? String((e as { name: unknown }).name) : "";
  if (name === "NotAllowedError" || name === "SecurityError" || name === "PermissionDeniedError") return "denied";
  if (name === "NotFoundError" || name === "OverconstrainedError" || name === "DevicesNotFoundError") return "no-device";
  if (name === "NotReadableError" || name === "TrackStartError" || name === "AbortError") return "busy";
  return "error";
}

export class VoiceRecorder {
  private current: RecorderState = { kind: "idle" };
  private readonly listeners = new Set<() => void>();
  private stream: Stream | null = null;
  private recorder: Recorder | null = null;
  private chunks: Blob[] = [];
  private timer: unknown = null;
  /** Bumped by cancel/release: an answer that arrives for an older session is thrown away (and its stream stopped). */
  private session = 0;

  constructor(
    private readonly env: RecorderEnv,
    /** Called with the WAV when a recording stops (by the user, or at VOICE_MAX_SECONDS). */
    private readonly onRecorded: (wav: Uint8Array) => void,
  ) {}

  get state(): RecorderState {
    return this.current;
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  private set(state: RecorderState) {
    this.current = state;
    for (const fn of this.listeners) fn();
  }

  private fail(problem: RecorderProblem) {
    this.release(false);
    this.set({ kind: problem, message: messages(this.env.where)[problem] });
  }

  /** Asks for the microphone (if needed) and starts recording. Ignored while a request or recording is under way. */
  async start(): Promise<void> {
    const k = this.current.kind;
    if (k === "requesting" || k === "recording" || k === "stopping") return;
    const { getUserMedia, createRecorder } = this.env;
    if (!this.env.secure || !getUserMedia || !createRecorder) return this.fail("unsupported");
    const session = ++this.session;
    this.set({ kind: "requesting" });
    // already denied (where the browser can tell): say so instead of asking again
    const permission = await this.env.permission().catch(() => null);
    if (session !== this.session) return; // cancelled meanwhile
    if (permission === "denied") return this.fail("denied");
    let stream: Stream;
    try {
      stream = await getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
    } catch (e) {
      if (session === this.session) this.fail(problemOf(e));
      return;
    }
    if (session !== this.session) return stopAll(stream); // cancelled while the prompt was open
    this.stream = stream;
    try {
      const recorder = createRecorder(stream);
      this.chunks = [];
      recorder.listen(
        (data) => {
          if (session === this.session && data.size) this.chunks.push(data);
        },
        () => void this.finish(session),
      );
      recorder.start();
      this.recorder = recorder;
    } catch (e) {
      return this.fail(problemOf(e));
    }
    this.timer = this.env.setTimer(() => this.stop(), VOICE_MAX_SECONDS * 1000);
    this.set({ kind: "recording", startedAt: this.env.now() });
  }

  /** Ends the recording; onRecorded gets the WAV once it is converted. */
  stop(): void {
    if (this.current.kind !== "recording" || !this.recorder) return;
    this.set({ kind: "stopping" });
    this.recorder.stop(); // → onstop → finish
  }

  private async finish(session: number) {
    if (session !== this.session) return; // cancelled (its tracks are already stopped): the audio is dropped
    const blob = new Blob(this.chunks, { type: this.chunks[0]?.type ?? "audio/webm" });
    this.release(false);
    let wav: Uint8Array;
    try {
      wav = await this.env.toWav(blob);
    } catch {
      return session === this.session ? this.fail("error") : undefined;
    }
    if (session !== this.session) return; // cancelled while converting
    this.set({ kind: "idle" });
    this.onRecorded(wav);
  }

  /** Drops the request or recording (the audio is discarded) and goes back to idle. */
  cancel(): void {
    this.release(true);
    this.set({ kind: "idle" });
  }

  /**
   * Stops the microphone and timer. With `cancel` (unmount), any answer still on its way is dropped and the state
   * is quietly idle again (no listener is told: the component is going away). Safe to call more than once.
   */
  release(cancel = true): void {
    if (cancel) {
      this.session++;
      this.current = { kind: "idle" };
    }
    if (this.timer !== null) this.env.clearTimer(this.timer);
    this.timer = null;
    const recorder = this.recorder;
    this.recorder = null;
    if (recorder && recorder.state !== "inactive") recorder.stop(); // its onstop finds the session moved on
    if (this.stream) stopAll(this.stream);
    this.stream = null;
    this.chunks = [];
  }
}

const stopAll = (stream: Stream) => stream.getTracks().forEach((t) => t.stop());

/** The real browser environment (the webview, or a browser tab in development). */
export function browserEnv(toWav: RecorderEnv["toWav"]): RecorderEnv {
  const nav = typeof navigator === "undefined" ? undefined : navigator;
  const gum = nav?.mediaDevices?.getUserMedia?.bind(nav.mediaDevices);
  const Rec = typeof MediaRecorder === "undefined" ? undefined : MediaRecorder;
  const tauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
  const os = nav?.userAgent ?? "";
  return {
    ...(gum ? { getUserMedia: gum } : {}),
    ...(Rec
      ? {
          createRecorder: (s: Stream): Recorder => {
            const r = new Rec(s as MediaStream);
            return {
              start: () => r.start(),
              stop: () => r.stop(),
              get state() {
                return r.state;
              },
              listen: (onData, onStop) => {
                r.ondataavailable = (e) => onData(e.data);
                r.onstop = onStop;
              },
            };
          },
        }
      : {}),
    secure: typeof window !== "undefined" && window.isSecureContext,
    permission: async () => {
      try {
        return (await nav?.permissions?.query({ name: "microphone" as PermissionName }))?.state ?? null;
      } catch {
        return null; // Firefox and older WebKit can't query "microphone"
      }
    },
    toWav,
    where: !tauri ? "browser" : /Mac/.test(os) ? "macos-app" : /Windows/.test(os) ? "windows-app" : "app",
    now: () => Date.now(),
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
  };
}
