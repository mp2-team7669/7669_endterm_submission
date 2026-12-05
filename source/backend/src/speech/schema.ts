// @pipeline voice-input
/**
 * What the bridge's voice methods return to the desktop app, and the recording limits both sides share.
 * Browser-safe (zod only): the webview imports it as `@paws/core/voice` and validates every reply.
 *
 *   voice.transcribe { wav: base64 }               16 kHz mono 16-bit WAV recorded in the webview
 *   voice.review     { text, language: en | es }   the user's edit of the original words, reviewed again
 *
 * Both return a VoiceResult: a review to show (the original words, what PAWS will read, and for Spanish the
 * checked English), or a refusal with a fixed message (nothing heard, another language, or a transcript that
 * looked like a recovery phrase or key, which is never returned). Errors (a missing model, a bad recording) come
 * back as the call's error, without file paths.
 */
import { z } from "zod";

/** What Whisper takes and the webview records: 16 kHz, mono, 16-bit PCM WAV. */
export const VOICE_SAMPLE_RATE = 16_000;
/** The longest recording the app makes; the bridge refuses a longer one. */
export const VOICE_MAX_SECONDS = 30;
/** A WAV of VOICE_MAX_SECONDS at 16 kHz mono 16-bit, plus room for its header. */
export const VOICE_MAX_WAV_BYTES = VOICE_MAX_SECONDS * VOICE_SAMPLE_RATE * 2 + 1024;

export const VoiceLanguage = z.enum(["en", "es"]);
export type VoiceLanguage = z.infer<typeof VoiceLanguage>;

export const VoiceSpan = z.strictObject({
  start: z.number().int().nonnegative(),
  end: z.number().int().nonnegative(),
  kind: z.enum(["amount", "token", "address", "ens", "network", "recipient", "txhash"]),
  label: z.string(),
});
export type VoiceSpan = z.infer<typeof VoiceSpan>;

/** One row of "What PAWS will read"; `text: null` means a transaction value nobody said ("needs confirmation"). */
export const VoiceRow = z.strictObject({ label: z.string(), text: z.string().nullable() });
export type VoiceRow = z.infer<typeof VoiceRow>;

export const VoiceReview = z.strictObject({
  status: z.literal("review"),
  language: VoiceLanguage,
  /** Whisper's language probability; null for an edited text. */
  languageProbability: z.number().nullable(),
  /** The words as said (or edited): what the user reviews. Spans point into it. */
  original: z.string(),
  /** What the chat sends: the original for English, the checked translation for Spanish. */
  english: z.string(),
  /** Why the translation can't be trusted; non-empty = it can't be sent. Always empty for English. */
  problems: z.array(z.string()),
  intent: z.string().nullable(),
  /** Looks like a transaction: show the warning. */
  financial: z.boolean(),
  spans: z.array(VoiceSpan),
  rows: z.array(VoiceRow),
  warning: z.string().nullable(),
  audioMs: z.number().nullable(),
  transcriptionMs: z.number().nullable(),
  translationMs: z.number().nullable(),
});
export type VoiceReview = z.infer<typeof VoiceReview>;

export const VoiceRefused = z.strictObject({
  status: z.literal("refused"),
  reason: z.enum(["empty", "language", "secret"]),
  message: z.string(),
});
export type VoiceRefused = z.infer<typeof VoiceRefused>;

export const VoiceResult = z.discriminatedUnion("status", [VoiceReview, VoiceRefused]);
export type VoiceResult = z.infer<typeof VoiceResult>;
