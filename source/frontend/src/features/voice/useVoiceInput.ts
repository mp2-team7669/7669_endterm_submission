// @pipeline voice-input
/**
 * The chat's voice input as React state: one VoiceSession (session.ts) per mounted chat, its view, and what the
 * composer's microphone button should say. The microphone is released on unmount (release() leaves the session
 * usable, so React's StrictMode remount in development is harmless). `send` is the chat's normal send.
 */
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { reviewEdit, transcribe } from "./api";
import { browserEnv } from "./recorder";
import { VoiceSession, type VoiceView } from "./session";
import { toWav } from "./wav";

export interface MicButton {
  label: string;
  /** Recording: the button stops it. */
  active: boolean;
  /** Asking for permission, stopping or transcribing: the button does nothing. */
  busy: boolean;
}

export function micButton(view: VoiceView): MicButton {
  if (view.phase === "processing") return { label: "Transcribing your message", active: false, busy: true };
  if (view.phase !== "mic") return { label: "Speak a message", active: false, busy: false };
  switch (view.recorder.kind) {
    case "recording":
      return { label: "Stop recording", active: true, busy: false };
    case "requesting":
      return { label: "Waiting for microphone permission", active: false, busy: true };
    case "stopping":
      return { label: "Finishing the recording", active: false, busy: true };
    default:
      return { label: "Speak a message", active: false, busy: false };
  }
}

export function useVoiceInput(send: (text: string) => void): { session: VoiceSession; view: VoiceView; button: MicButton } {
  const sendRef = useRef(send);
  sendRef.current = send;
  const [session] = useState(() => new VoiceSession({ env: browserEnv(toWav), transcribe, reviewEdit, send: (t) => sendRef.current(t) }));
  useEffect(() => () => session.release(), [session]);
  const view = useSyncExternalStore(session.subscribe, () => session.state);
  return { session, view, button: micButton(view) };
}
