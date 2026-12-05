// @pipeline voice-input
/**
 * The voice methods of the Node bridge (backend/server/voice.ts), through the Tauri backend_call: the recording in,
 * a review out (or a refusal). Every reply is validated. Transcription and translation run on this computer.
 */
import { VoiceResult, type VoiceLanguage } from "@paws/core/voice";
import { call } from "@/lib/backend";
import { toBase64 } from "./wav";

export const transcribe = async (wav: Uint8Array) => VoiceResult.parse(await call("voice.transcribe", { wav: toBase64(wav) }));

/** The user's edit of their own words, reviewed again (Spanish is translated again). */
export const reviewEdit = async (text: string, language: VoiceLanguage) => VoiceResult.parse(await call("voice.review", { text, language }));
