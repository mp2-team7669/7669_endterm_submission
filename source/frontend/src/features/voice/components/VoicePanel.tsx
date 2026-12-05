// @pipeline voice-input
/**
 * What the chat shows above the composer for a voice message: the microphone's state (asking for permission,
 * recording with its time, transcribing, or why it can't record), then the review of the words heard. The review
 * shows the original words with their values marked, "What PAWS will read", and for Spanish the separately
 * labelled English interpretation PAWS will receive; Send / Edit / Record again / Cancel. Text is always rendered
 * as text, never as HTML. Send only puts the message into the chat; the review card and the PIN still decide.
 */
import { useEffect, useId, useState } from "react";
import { VOICE_MAX_SECONDS, type VoiceReview } from "@paws/core/voice";
import { Icon } from "@/components/Icon";
import type { RecorderState } from "../recorder";
import type { VoiceSession, VoiceView } from "../session";
import styles from "./VoicePanel.module.css";
import { COMPUTER } from "@/lib/phone";

export function VoicePanel({ session, view }: { session: VoiceSession; view: VoiceView }) {
  switch (view.phase) {
    case "mic":
      return <MicStatus session={session} state={view.recorder} />;
    case "processing":
      return (
        <Notice tone="busy" text={`Transcribing on this ${COMPUTER}…`}>
          <button type="button" className={styles.secondary} onClick={() => session.cancel()}>
            Cancel
          </button>
        </Notice>
      );
    case "refused":
    case "failed":
      return (
        <Notice tone="problem" text={view.message}>
          <button type="button" className={styles.secondary} onClick={() => session.cancel()}>
            Dismiss
          </button>
          <button type="button" className={styles.primary} onClick={() => session.recordAgain()}>
            Record again
          </button>
        </Notice>
      );
    case "review":
      return <ReviewCard session={session} review={view.review} editing={view.editing} checking={view.checking} />;
  }
}

function MicStatus({ session, state }: { session: VoiceSession; state: RecorderState }) {
  switch (state.kind) {
    case "idle":
      return null;
    case "requesting":
      return (
        <Notice tone="busy" text="Waiting for microphone permission…">
          <button type="button" className={styles.secondary} onClick={() => session.cancel()}>
            Cancel
          </button>
        </Notice>
      );
    case "recording":
      return (
        <Notice tone="recording" text={<Elapsed since={state.startedAt} />}>
          <button type="button" className={styles.secondary} onClick={() => session.cancel()}>
            Cancel
          </button>
          <button type="button" className={styles.primary} onClick={() => session.mic()}>
            Stop
          </button>
        </Notice>
      );
    case "stopping":
      return <Notice tone="busy" text="Finishing the recording…" />;
    default:
      // denied / unsupported / no-device / busy / error
      return (
        <Notice tone="problem" text={state.message}>
          <button type="button" className={styles.secondary} onClick={() => session.cancel()}>
            Dismiss
          </button>
          {state.kind !== "unsupported" && (
            <button type="button" className={styles.primary} onClick={() => session.recordAgain()}>
              Try again
            </button>
          )}
        </Notice>
      );
  }
}

function Notice({ tone, text, children }: { tone: "busy" | "recording" | "problem"; text: React.ReactNode; children?: React.ReactNode }) {
  return (
    <div className={styles.notice} data-tone={tone} role={tone === "problem" ? "alert" : "status"}>
      {tone === "recording" && <span className={styles.dot} aria-hidden="true" />}
      <span className={styles.noticeText}>{text}</span>
      {children && <span className={styles.noticeButtons}>{children}</span>}
    </div>
  );
}

/** "Recording 0:07 / 0:30 (on this computer)", ticking. */
function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(since);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(t);
  }, []);
  const s = Math.max(0, Math.floor((now - since) / 1000));
  return (
    <>
      Recording {Math.floor(s / 60)}:{String(s % 60).padStart(2, "0")} / 0:{String(VOICE_MAX_SECONDS).padStart(2, "0")} (on this {COMPUTER}, nothing is uploaded)
    </>
  );
}

/** The words with each value marked; colour is never the only signal (each mark has its label). */
export function Highlighted({ text, spans }: Pick<VoiceReview, "spans"> & { text: string }) {
  const parts: React.ReactNode[] = [];
  let at = 0;
  for (const s of spans) {
    if (s.start < at || s.end > text.length) continue;
    parts.push(text.slice(at, s.start));
    parts.push(
      <mark key={s.start} className={styles.value} data-kind={s.kind} title={s.label}>
        {text.slice(s.start, s.end)}
      </mark>,
    );
    at = s.end;
  }
  parts.push(text.slice(at));
  return <>{parts}</>;
}

export function ReviewCard({ session, review, editing, checking }: { session: VoiceSession; review: VoiceReview; editing: boolean; checking: boolean }) {
  const spanish = review.language === "es";
  return (
    <section className={styles.card} aria-label="Review your voice message">
      <header className={styles.header}>
        <span className={styles.icon} aria-hidden="true">
          <Icon name="mic" size={16} />
        </span>
        <span className={styles.kicker}>Review your voice message</span>
        {spanish && <span className={styles.badge}>Spanish detected</span>}
      </header>

      {editing ? (
        <EditBox key={review.original} session={session} original={review.original} checking={checking} />
      ) : (
        <p className={styles.transcript} aria-label="What you said">
          <Highlighted text={review.original} spans={review.spans} />
        </p>
      )}

      {review.rows.length > 0 && (
        <div className={styles.read}>
          <span className={styles.label}>What PAWS will read</span>
          <dl className={styles.rows}>
            {review.rows.map((r) => (
              <div key={r.label} className={styles.row}>
                <dt>{r.label}</dt>
                <dd data-missing={r.text === null}>{r.text ?? "needs confirmation"}</dd>
              </div>
            ))}
          </dl>
        </div>
      )}

      {spanish && (
        <div className={styles.english}>
          <span className={styles.label}>English interpretation (what PAWS receives)</span>
          <p>{review.english}</p>
        </div>
      )}

      {review.problems.length > 0 && (
        <div className={styles.problems} role="alert">
          <p>The translation can't be trusted, so it can't be sent:</p>
          <ul>
            {review.problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
          <p>Edit your Spanish, record again or cancel.</p>
        </div>
      )}

      {review.warning && (
        <p className={styles.warning} role="note">
          <Icon name="info" size={16} />
          <span>{review.warning}</span>
        </p>
      )}

      {!editing && (
        <>
          <p className={styles.hint}>Send only puts this message into the chat. Nothing is signed without the review card and your PIN.</p>
          <div className={styles.buttons}>
            <button type="button" className={styles.secondary} onClick={() => session.cancel()}>
              Cancel
            </button>
            <button type="button" className={styles.secondary} onClick={() => session.recordAgain()}>
              Record again
            </button>
            <button type="button" className={styles.secondary} disabled={checking} onClick={() => session.edit(true)}>
              Edit
            </button>
            <button type="button" className={styles.primary} disabled={!session.canSend()} onClick={() => session.send()}>
              Send
            </button>
          </div>
        </>
      )}
    </section>
  );
}

function EditBox({ session, original, checking }: { session: VoiceSession; original: string; checking: boolean }) {
  const [text, setText] = useState(original);
  const id = useId();
  return (
    <form
      className={styles.edit}
      onSubmit={(e) => {
        e.preventDefault();
        void session.applyEdit(text);
      }}
    >
      <label className={styles.label} htmlFor={id}>
        Edit what you said
      </label>
      <textarea id={id} className={styles.textarea} value={text} rows={3} maxLength={2000} disabled={checking} onChange={(e) => setText(e.target.value)} />
      <div className={styles.buttons}>
        <button type="button" className={styles.secondary} disabled={checking} onClick={() => session.edit(false)}>
          Keep the original
        </button>
        <button type="submit" className={styles.primary} disabled={checking || !text.trim()}>
          {checking ? "Checking…" : "Check again"}
        </button>
      </div>
    </form>
  );
}
