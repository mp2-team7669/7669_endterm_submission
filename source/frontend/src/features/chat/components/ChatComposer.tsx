import { forwardRef, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { Icon } from "@/components/Icon";
import type { MicButton } from "@/features/voice";
import styles from "./ChatComposer.module.css";
import { COMPUTER } from "@/lib/phone";

const PHONE = Boolean(import.meta.env.VITE_PAWS_PHONE);

interface ChatComposerProps {
  value: string;
  onChange: (value: string) => void;
  onSubmit: (text: string) => void;
  onPause?: () => void;
  onAttach?: () => void;
  onVoice?: () => void;
  /** The microphone's label and state (features/voice); without it the button is a plain "Speak a message". */
  voice?: MicButton;
  placeholder?: string;
  /** Mittens is still replying: you can type, but not send yet. */
  busy?: boolean;
  /** The Attach button's chip (spec document-attachments §9): its text, and whether it can be sent or removed. */
  attachment?: { label: string; state: "checking" | "ready" | "rejected" } | null;
  onRemoveAttachment?: () => void;
  /** A file was pasted: ignored (files only come in through the Attach button). */
  onPasteFile?: () => void;
  /** The Attach button is off (the browser preview has no file dialog). */
  attachDisabled?: boolean;
}

/** "Ask Mittens anything" input with attach, voice and send buttons. Enter sends, Shift+Enter adds a line. */
export const ChatComposer = forwardRef<HTMLTextAreaElement, ChatComposerProps>(function ChatComposer(
  {
    value,
    onChange,
    onSubmit,
    onPause,
    onAttach,
    onVoice,
    voice,
    placeholder = "Ask Mittens anything",
    busy = false,
    attachment = null,
    onRemoveAttachment,
    onPasteFile,
    attachDisabled = false,
  },
  ref,
) {
  // A picked invoice can be sent with no text (it gets its card).
  const canSend = !busy && (value.trim().length > 0 || attachment?.state === "ready");
  const [attachMenuOpen, setAttachMenuOpen] = useState(false);
  const composerRef = useRef<HTMLFormElement>(null);

  useEffect(() => {
    if (!attachMenuOpen) return;
    function onDocDown(e: MouseEvent) {
      if (composerRef.current && !composerRef.current.contains(e.target as Node)) {
        setAttachMenuOpen(false);
      }
    }
    function onKey(e: globalThis.KeyboardEvent) {
      if (e.key === "Escape") setAttachMenuOpen(false);
    }
    document.addEventListener("mousedown", onDocDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDocDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [attachMenuOpen]);

  useEffect(() => {
    if (attachment) setAttachMenuOpen(false);
  }, [attachment]);

  function submit(e?: FormEvent) {
    e?.preventDefault();
    if (canSend) onSubmit(value.trim());
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit();
    }
  }

  return (
    <form ref={composerRef} className={styles.composer} onSubmit={submit}>
      {attachMenuOpen && (
        <div className={styles.attachPopover} role="menu" aria-label="Attach document">
          {PHONE ? (
            // Invoices are read by the desktop's sandboxed PDF reader, which the phone does not have.
            <div className={styles.attachOption} role="menuitem" aria-disabled="true">
              <span className={styles.attachOptionIcon} aria-hidden="true">
                <Icon name="monitor" size={16} strokeWidth={2.2} />
              </span>
              <span className={styles.attachOptionText}>
                <strong>Invoices: desktop app only</strong>
                <span>Attach PDF invoices from PAWS on your {COMPUTER}.</span>
              </span>
            </div>
          ) : (
          <button
            type="button"
            className={styles.attachOption}
            role="menuitem"
            onClick={() => {
              setAttachMenuOpen(false);
              onAttach?.();
            }}
          >
            <span className={styles.attachOptionIcon} aria-hidden="true">
              <Icon name="arrowUp" size={16} strokeWidth={2.2} />
            </span>
            <span className={styles.attachOptionText}>
              <strong>Upload from {COMPUTER}</strong>
              <span>PDF only · up to 5 MB</span>
            </span>
          </button>
          )}
        </div>
      )}
      {attachment && (
        <div className={styles.attachment} data-state={attachment.state} role="status">
          <span className={styles.pdfBadge} aria-hidden="true">
            PDF
          </span>
          <div className={styles.attachmentInfo}>
            <span className={styles.attachmentTitle}>
              {attachment.state === "checking" ? "Checking the invoice…" : attachment.label}
            </span>
            <span className={styles.attachmentSub}>
              {attachment.state === "checking"
                ? "Uploading & scanning PDF…"
                : attachment.state === "ready"
                  ? "PDF · Ready to send"
                  : "Unable to attach"}
            </span>
          </div>
          {attachment.state !== "checking" && (
            <button type="button" className={styles.attachmentRemove} onClick={onRemoveAttachment} aria-label="Remove the attachment">
              <Icon name="close" size={14} />
            </button>
          )}
          {attachment.state === "checking" && (
            <div className={styles.progressTrack} aria-hidden="true">
              <div className={styles.progressBar} />
            </div>
          )}
        </div>
      )}
      <button
        type="button"
        className={styles.iconButton}
        onClick={() => setAttachMenuOpen((o) => !o)}
        disabled={(attachDisabled && !PHONE) || attachment?.state === "checking"}
        aria-label="Attach invoice"
        aria-expanded={attachMenuOpen}
        title="Attach invoice"
      >
        <Icon name="paperclip" size={22} />
      </button>
      <label className="visually-hidden" htmlFor="chat-composer-input">
        Message Mittens
      </label>
      <textarea
        id="chat-composer-input"
        ref={ref}
        className={styles.input}
        rows={1}
        value={value}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={onKeyDown}
        onPaste={(e) => {
          if (e.clipboardData.files.length > 0) {
            e.preventDefault();
            onPasteFile?.();
          }
        }}
      />
      <button
        type="button"
        className={styles.iconButton}
        onClick={onVoice}
        disabled={voice?.busy}
        aria-label={voice?.label ?? "Speak a message"}
        aria-pressed={voice ? voice.active : undefined}
        data-recording={voice?.active || undefined}
      >
        <Icon name="mic" size={22} />
      </button>
      {busy ? (
        <button type="button" className={styles.send} onClick={onPause} aria-label="Pause agent" title="Pause agent">
          <Icon name="pause" size={18} strokeWidth={2.4} />
        </button>
      ) : (
        <button type="submit" className={styles.send} disabled={!canSend} aria-label="Send message">
          <Icon name="arrowUp" size={20} strokeWidth={2.2} />
        </button>
      )}
    </form>
  );
});
