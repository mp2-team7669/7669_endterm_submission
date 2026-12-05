// @pipeline voice-input
/**
 * One voice message, from the microphone button to Send: record (recorder.ts) → transcribe and review on this
 * computer (the bridge) → the user checks their own words (Spanish: plus the English PAWS will receive) → Send hands
 * the English to the chat's normal send, the same as typed text. Edit reviews the edited words again; Record again
 * starts over; Cancel drops everything. Framework-free: the hook subscribes, tests drive it directly.
 *
 * Send is refused while the translation has problems (a value dropped, changed or added; a decimal comma). Nothing
 * here prepares, approves or signs anything: Send only puts text into the chat, where the review card and the PIN
 * still decide.
 */
import type { VoiceLanguage, VoiceResult, VoiceReview } from "@paws/core/voice";
import { VoiceRecorder, type RecorderEnv, type RecorderState } from "./recorder";

export type VoiceView =
  | { phase: "mic"; recorder: RecorderState }
  | { phase: "processing" }
  | { phase: "review"; review: VoiceReview; editing: boolean; checking: boolean }
  | { phase: "refused"; message: string }
  | { phase: "failed"; message: string };

export interface VoiceSessionDeps {
  env: RecorderEnv;
  transcribe: (wav: Uint8Array) => Promise<VoiceResult>;
  reviewEdit: (text: string, language: VoiceLanguage) => Promise<VoiceResult>;
  /** The chat's normal send (ChatPanel → useChatStore().send), the same as typed text. */
  send: (text: string) => void;
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export class VoiceSession {
  private view: VoiceView;
  private readonly listeners = new Set<() => void>();
  readonly recorder: VoiceRecorder;
  /** Bumped by cancel / record again / release: a late transcription for an abandoned message is dropped. */
  private turn = 0;

  constructor(private readonly deps: VoiceSessionDeps) {
    this.recorder = new VoiceRecorder(deps.env, (wav) => void this.transcribe(wav));
    this.recorder.subscribe(() => {
      if (this.view.phase === "mic") this.set({ phase: "mic", recorder: this.recorder.state });
    });
    this.view = { phase: "mic", recorder: this.recorder.state };
  }

  get state(): VoiceView {
    return this.view;
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  private set(view: VoiceView) {
    this.view = view;
    for (const fn of this.listeners) fn();
  }

  /** The microphone button: start (or retry after a problem), or stop a recording. Ignored while busy. */
  mic(): void {
    if (this.view.phase === "processing") return;
    if (this.view.phase === "mic") {
      const k = this.view.recorder.kind;
      if (k === "recording") return this.recorder.stop();
      if (k === "requesting" || k === "stopping") return; // one session at a time
    }
    if (this.view.phase === "review" && this.view.checking) return;
    this.recordAgain();
  }

  /** Drops the current review or refusal and records a new message. */
  recordAgain(): void {
    this.turn++;
    this.set({ phase: "mic", recorder: this.recorder.state });
    void this.recorder.start();
  }

  private async transcribe(wav: Uint8Array) {
    const turn = ++this.turn;
    this.set({ phase: "processing" });
    let r: VoiceResult;
    try {
      r = await this.deps.transcribe(wav);
    } catch (e) {
      if (turn === this.turn) this.set({ phase: "failed", message: errText(e) });
      return;
    }
    if (turn === this.turn) this.show(r);
  }

  private show(r: VoiceResult) {
    this.set(r.status === "review" ? { phase: "review", review: r, editing: false, checking: false } : { phase: "refused", message: r.message });
  }

  /** Opens or closes the editor for the original words. */
  edit(open: boolean): void {
    if (this.view.phase === "review" && !this.view.checking) this.set({ ...this.view, editing: open });
  }

  /** Reviews the edited words again (Spanish is translated again); the old review stays until the new one is back. */
  async applyEdit(text: string): Promise<void> {
    if (this.view.phase !== "review" || this.view.checking || !text.trim()) return;
    const { review } = this.view;
    const turn = ++this.turn;
    this.set({ ...this.view, checking: true });
    let r: VoiceResult;
    try {
      r = await this.deps.reviewEdit(text, review.language);
    } catch (e) {
      if (turn === this.turn) this.set({ phase: "failed", message: errText(e) });
      return;
    }
    if (turn === this.turn) this.show(r);
  }

  /** Whether Send is allowed: a review with text and no translation problems, not mid-edit. */
  canSend(): boolean {
    return this.view.phase === "review" && !this.view.editing && !this.view.checking && this.view.review.problems.length === 0 && this.view.review.english.trim().length > 0;
  }

  /** Hands the English to the chat's normal send and closes the review. */
  send(): void {
    if (!this.canSend() || this.view.phase !== "review") return;
    const text = this.view.review.english;
    this.reset();
    this.deps.send(text);
  }

  /** Cancel: stops any recording, drops any review; nothing is sent. */
  cancel(): void {
    this.reset();
  }

  private reset() {
    this.turn++;
    this.recorder.cancel();
    this.set({ phase: "mic", recorder: this.recorder.state });
  }

  /** Unmount: the microphone is released and anything still on its way is dropped. */
  release(): void {
    this.turn++;
    this.recorder.release();
    this.view = { phase: "mic", recorder: this.recorder.state };
  }
}
