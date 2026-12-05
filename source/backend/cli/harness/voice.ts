// @pipeline voice-input
/**
 * `/voice` in the harness session (and `pnpm harness voice` to try transcription alone):
 * record → transcribe locally (Whisper Base, whisper.cpp) → confident English only (anything else is refused:
 * goal 261202-voice-english) → review of the words → Send / Edit / Record again / Cancel. The Spanish
 * translation path below is kept but no longer reached.
 *
 * It only produces text. The confirmed English (as heard, or the checked translation of the Spanish the
 * user reviewed) is handed to the session's typed-message path (Session.message), so it goes through
 * exactly the same pipeline as typed text: Prompt Guard, secret scrubbing, intent and slots,
 * clarification, prechecks, policy, the review card and the PIN. Nothing here signs, prepares or decides
 * anything. A translation with problems (a value dropped, changed or added; a decimal comma) can't be sent.
 * Another language, or an uncertain language guess, is never assumed to be English: the user records again.
 *
 * Privacy: audio is recorded to a fresh 0700 temp folder and deleted when this returns (sent,
 * cancelled or failed). Transcripts are printed for review, never logged or saved. A transcript that
 * looks like a recovery phrase or key is discarded without being shown.
 *
 * Review: highlightTranscript() (voiceReview.ts) cleans the transcript of terminal control characters
 * once, and that exact text is what is highlighted, shown and sent.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { convertToWhisperWav, SpeechError } from "../../src/speech/audio";
import { languageName, WHISPER_BASE, type VoiceConfig } from "../../src/speech/config";
import type { VoiceLanguage } from "../../src/speech/schema";
import { startRecording, type Recording } from "../../src/speech/recorder";
import { languageProblem, looksSecret, reviewTranscript as reviewShared, type Review } from "../../src/speech/review";
import { checkModel, transcribe, type TranscriptionResult } from "../../src/speech/transcriber";
import { loadTranslator, type Translation, type Translator } from "../../src/speech/translate";
import type { Terminal } from "./terminal";
import { cleanTranscriptText, reviewLines, type Highlights } from "./voiceReview";

export { languageProblem, type Review };

export interface VoiceDeps {
  record?: (cfg: VoiceConfig, out: string) => Recording;
  transcribe?: (wav: string, cfg: VoiceConfig) => Promise<TranscriptionResult>;
  /** Defaults to Opus-MT from the models dir, loaded once per process on the first Spanish transcript. */
  translator?: (cfg: VoiceConfig) => Promise<Translator>;
  /** Defaults to a fresh 0700 folder under cfg.tmpDir. */
  makeTempDir?: (cfg: VoiceConfig) => string;
  removeDir?: (dir: string) => void;
}

/** What /voice hands to the session: the review of the original words, and the English to send. */
export interface VoiceResult {
  language: VoiceLanguage;
  /** Highlights on the ORIGINAL transcript (what the user said and confirmed); VOICE CHECK compares the card with it. */
  review: Highlights;
  /** The English the pipeline receives: the transcript itself, or its checked translation. */
  send: string;
}

type Ask = Pick<Terminal, "ask">;

const failed = (e: SpeechError): TranscriptionResult => ({ status: "error", text: "", language: null, languageProbability: null, audioDurationMs: 0, transcriptionTimeMs: 0, error: { code: e.code, message: e.message } });

/** A fresh folder for recordings (mkdtemp makes it 0700). */
const tempDir = (cfg: VoiceConfig) => mkdtempSync(join(cfg.tmpDir, "paws-voice-"));

/** The language and timing lines after transcription (also used by `pnpm harness voice`); reviewLines() shows the transcript. */
export function describe(t: Omit<TranscriptionResult, "text">): string[] {
  const lang = t.language
    ? `${languageName(t.language)} (${t.language}${t.languageProbability !== null ? `, p = ${t.languageProbability.toFixed(2)}` : ""})`
    : "not detected";
  const lines = [`Detected language: ${lang}`];
  lines.push(`(${(t.audioDurationMs / 1000).toFixed(1)} s of audio, transcribed in ${(t.transcriptionTimeMs / 1000).toFixed(1)} s on this computer)`);
  return lines;
}

/** The English interpretation and, when it can't be trusted, why (shown under the original transcript). */
export function translationLines(t: Translation): string[] {
  const lines = [`English interpretation (what PAWS receives; translated on this computer in ${(t.translationMs / 1000).toFixed(1)} s): ${t.english}`];
  if (t.problems.length) {
    lines.push("The translation can't be trusted, so it can't be sent:", ...t.problems.map((p) => `  ✗ ${p}`), "Edit your Spanish text, record again or cancel.");
  }
  return lines;
}

/**
 * The shared review (src/speech/review.ts) of a transcript cleaned for the terminal. Null, with the reason printed,
 * when the translator isn't installed (only Spanish needs it).
 */
export async function reviewTranscript(text: string, language: VoiceLanguage, cfg: VoiceConfig, deps: Pick<VoiceDeps, "translator"> = {}): Promise<Review | null> {
  try {
    return await reviewShared(cleanTranscriptText(text), language, () => (deps.translator ?? loadTranslator)(cfg));
  } catch (e) {
    if (!(e instanceof SpeechError)) throw e;
    console.log(e.message);
    return null;
  }
}

/** The review as printed: the original with its values, and for Spanish the English interpretation and any problems. */
export function reviewBlock(r: Review): string[] {
  return [...(r.translation ? ["Spanish detected: review your own words; PAWS receives the English interpretation below."] : []), ...reviewLines(r.highlights), ...(r.translation ? translationLines(r.translation) : [])];
}

/**
 * Records and transcribes until the user sends, or cancels. Returns what the user confirmed (the review of
 * their own words, and the English to send) or null. Temp audio is always deleted.
 */
export async function captureVoice(term: Ask, cfg: VoiceConfig, deps: VoiceDeps = {}, opts: { send?: string } = {}): Promise<VoiceResult | null> {
  const send = opts.send ?? "Send";
  try {
    checkModel(cfg); // before asking anyone to speak
  } catch (e) {
    if (e instanceof SpeechError) {
      console.log(e.message);
      return null;
    }
    throw e;
  }
  const dir = (deps.makeTempDir ?? tempDir)(cfg);
  const remove = deps.removeDir ?? ((d: string) => rmSync(d, { recursive: true, force: true }));
  const record = deps.record ?? ((c, out) => startRecording(c, out));
  const run = deps.transcribe ?? ((wav, c) => transcribe(wav, c));
  try {
    for (let take = 1; ; take++) {
      const wav = join(dir, `take-${take}.wav`);
      let rec: Recording;
      try {
        rec = record(cfg, wav);
      } catch (e) {
        if (e instanceof SpeechError) {
          console.log(e.message);
          return null;
        }
        throw e;
      }
      console.log(`\n🎤 Recording (on this computer, nothing is uploaded). Press Enter to stop (at most ${cfg.maxSeconds} s).`);
      const stop = await term.ask("");
      if (stop === null) {
        rec.cancel();
        console.log("Recording cancelled.");
        return null;
      }
      let result: TranscriptionResult;
      try {
        const done = await rec.stop();
        if (done.reachedLimit) console.log(`Stopped at the ${cfg.maxSeconds} s limit.`);
        console.log(`Transcribing with ${WHISPER_BASE.name} (local)…`);
        result = await run(wav, cfg);
      } catch (e) {
        if (!(e instanceof SpeechError)) throw e;
        result = failed(e);
      } finally {
        remove(wav); // each take's audio is gone before the next one or the review
      }

      if (result.status !== "success") {
        console.log(result.status === "empty" ? "Nothing was heard in that recording." : (result.error?.message ?? "Transcription failed."));
        if (result.error && ["whisper_missing", "model_missing", "ffmpeg_missing", "mic_unconfigured"].includes(result.error.code)) return null;
        if (await again(term)) continue;
        return null;
      }
      if (looksSecret(result.text)) {
        console.log("That sounded like a recovery phrase or private key. It was discarded and not shown. Never say or type it into chat.");
        return null;
      }

      for (const line of describe(result)) console.log(line);
      const problem = languageProblem(result);
      if (problem) {
        console.log(problem);
        if (await again(term)) continue;
        return null;
      }
      const language: VoiceLanguage = result.language === "es" ? "es" : "en";
      const reviewOf = (text: string) => reviewTranscript(text, language, cfg, deps);
      const show = (r: Review) => {
        for (const line of reviewBlock(r)) console.log(line);
      };
      let review = await reviewOf(result.text);
      if (!review) return null;
      show(review);
      if (send === "Send") console.log("Nothing is sent until you choose Send. Sent text goes through the same checks as typed text.");
      for (;;) {
        const c = (await term.ask(`[Y] ${send}  [E] Edit  [R] Record again  [N] Cancel > `))?.trim().toLowerCase() ?? "n";
        if (c === "y" || c === "yes") {
          const out = review.translation ? review.translation.english : review.highlights.text;
          if (review.translation?.problems.length) console.log("The translation can't be trusted (see above), so it can't be sent. Edit, record again or cancel.");
          else if (out) return { language, review: review.highlights, send: out };
          else console.log("There is nothing to send.");
        } else if (c === "e") {
          // the user edits what they said (Spanish stays Spanish and is translated again)
          const edited = (await term.ask("Edit: ", { prefill: review.highlights.text }))?.trim() ?? "";
          if (!edited) {
            console.log("There is nothing to send. Edit again, record again or cancel.");
            continue;
          }
          if (looksSecret(edited)) {
            console.log("That looks like a recovery phrase or private key. It was discarded. Never type it into chat.");
            return null;
          }
          const next = await reviewOf(edited);
          if (!next) return null;
          review = next;
          show(review);
        } else if (c === "r") {
          break;
        } else if (c === "n" || c === "no" || c === "") {
          console.log(send === "Send" ? "Cancelled: nothing was sent." : "Cancelled.");
          return null;
        }
      }
    }
  } finally {
    try {
      remove(dir);
    } catch {
      console.log(`Warning: the temporary recording folder could not be deleted: ${dir}. Delete it yourself.`);
    }
  }
}

async function again(term: Ask): Promise<boolean> {
  const c = (await term.ask("[R] Record again  [N] Cancel > "))?.trim().toLowerCase();
  return c === "r";
}

/** `pnpm harness voice --file <audio>`: transcription only (testing, benchmarks); nothing is sent. */
export async function transcribeFile(file: string, cfg: VoiceConfig, deps: { makeTempDir?: VoiceDeps["makeTempDir"] } = {}): Promise<TranscriptionResult> {
  const dir = (deps.makeTempDir ?? tempDir)(cfg);
  try {
    const wav = join(dir, "input.wav");
    try {
      await convertToWhisperWav(cfg.ffmpegBin, file, wav);
    } catch (e) {
      if (!(e instanceof SpeechError)) throw e;
      return failed(e);
    }
    return await transcribe(wav, cfg);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
