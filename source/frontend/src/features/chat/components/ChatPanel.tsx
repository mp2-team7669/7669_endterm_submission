// @pipeline ui
/**
 * The Mittens column, on every main screen. Before the first message: the greeting and starter
 * prompts. After it: the conversation (shared across screens, features/chat/store.ts) with a
 * "New chat" button. The composer and model settings sit at the bottom either way.
 */
import { isTauri } from "@tauri-apps/api/core";
import { useEffect, useRef, useState } from "react";
import { Icon } from "@/components/Icon";
import { Panel } from "@/components/Panel";
import { onDocumentDrop } from "@/lib/documents";
import { prepareWhileTyping } from "@/lib/llmChoice";
import { useVoiceInput, VoicePanel } from "@/features/voice";
import { suggestedPrompts } from "../mockData";
import { useChatStore } from "../store";
import { useAgentContext } from "../useAgentContext";
import { ChatComposer } from "./ChatComposer";
import { ComposerOptions } from "./ComposerOptions";
import { ContextBar } from "./ContextBar";
import { Conversation } from "./Conversation";
import { LocalModelDialog } from "./LocalModelDialog";
import { MittensHero } from "./MittensHero";
import { SuggestionChips } from "./SuggestionChips";
import { PHONE } from "@/lib/phone";
import styles from "./ChatPanel.module.css";

/** What the chat is focused on, e.g. editing a scheduled payment. */
export interface ChatContext {
  /** "Editing Netflix" */
  label: string;
  /** Replace the starter prompts while this context is active. */
  suggestions: string[];
  onClear: () => void;
}

interface ChatPanelProps {
  /** Also told about each message the user sends (the conversation itself is handled here). */
  onSend?: (text: string) => void;
  context?: ChatContext | null;
  /** Starter prompts for this page, shown with the full greeting (kitten). A context's suggestions win. */
  suggestions?: string[];
  /**
   * Set on the menu screens that follow Figma's text-only greeting (e.g. Accounts & Wallets): their
   * own prompts in one column, no kitten.
   */
  pageSuggestions?: string[];
  /** Sit the greeting and suggestions higher in the column instead of centred. */
  raised?: boolean;
  /** Text typed into the composer when it opens (e.g. "Ask Mittens" on a news card); not sent. */
  initialDraft?: string;
}

/** Right column of the home screen: Mittens greeting, suggestions, the composer and model settings. */
export function ChatPanel({ onSend, context, suggestions = suggestedPrompts, pageSuggestions, raised = false, initialDraft }: ChatPanelProps) {
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const draft = useChatStore((s) => s.composerDraft);
  const setDraft = useChatStore((s) => s.setComposerDraft);
  const pickOption = useChatStore((s) => s.pickOption);
  const composerFocusSeq = useChatStore((s) => s.composerFocusSeq);
  useEffect(() => {
    if (initialDraft) setDraft(initialDraft);
  }, [initialDraft, setDraft]);
  useEffect(() => {
    if (composerFocusSeq > 0) inputRef.current?.focus();
  }, [composerFocusSeq]);
  const hasMessages = useChatStore((s) => s.messages.length > 0);
  const thinking = useChatStore((s) => s.thinking);
  const sendMessage = useChatStore((s) => s.send);
  const pause = useChatStore((s) => s.pause);
  const reset = useChatStore((s) => s.reset);
  const attachment = useChatStore((s) => s.attachment);
  const attachInvoice = useChatStore((s) => s.attachInvoice);
  const attachDropped = useChatStore((s) => s.attachDropped);
  // A PDF dragged onto the window goes to Rust from the OS; this only shows the hint and asks Rust to check it.
  const [dragging, setDragging] = useState(false);
  useEffect(() => {
    let stop: (() => void) | null = null;
    let gone = false;
    void onDocumentDrop(setDragging, () => void attachDropped()).then((s) => (gone ? s() : (stop = s)));
    return () => {
      gone = true;
      stop?.();
    };
  }, [attachDropped]);
  const removeAttachment = useChatStore((s) => s.removeAttachment);
  const refusePaste = useChatStore((s) => s.refusePaste);
  const ctx = useAgentContext();
  // voice input: a reviewed voice message goes through the same send() as typed text
  const voice = useVoiceInput((text) => send(text));

  function pick(prompt: string) {
    pickOption(prompt);
  }

  function send(text: string) {
    onSend?.(text);
    void sendMessage(text, ctx);
    setDraft("");
  }

  function newChat() {
    void reset();
    inputRef.current?.focus();
  }

  return (
    <Panel variant="plain" className={styles.panel} aria-label="Chat with Mittens">
      <div className={styles.header}>
        <p className={styles.label}>Mittens</p>
        {hasMessages && (
          <button type="button" className={styles.newChat} aria-label="New chat" onClick={newChat}>
            {import.meta.env.VITE_PAWS_PHONE ? <Icon name="plus" size={20} strokeWidth={2.2} /> : <><Icon name="plus" size={16} strokeWidth={2.2} /> New chat</>}
          </button>
        )}
      </div>
      {hasMessages ? (
        <Conversation />
      ) : (
        <div className={styles.body} data-raised={raised}>
          <MittensHero showArt={!pageSuggestions} mood={voice.view.phase === "mic" && voice.view.recorder.kind === "recording" ? "listening" : draft.trim() && !thinking ? "curious" : null} />
          <SuggestionChips prompts={context?.suggestions ?? pageSuggestions ?? suggestions} onPick={pick} columns={pageSuggestions ? 1 : 2} />
        </div>
      )}
      <div className={styles.footer} data-tutorial="composer">
        {context && <ContextBar label={context.label} onClear={context.onClear} />}
        <VoicePanel session={voice.session} view={voice.view} />
        <ChatComposer
          ref={inputRef}
          value={draft}
          onChange={(v) => {
            setDraft(v);
            if (isTauri()) prepareWhileTyping(v);
          }}
          onSubmit={send}
          onPause={() => void pause()}
          onVoice={() => voice.session.mic()}
          voice={voice.button}
          busy={thinking}
          onAttach={() => void attachInvoice()}
          attachDisabled={!isTauri() || Boolean(import.meta.env.VITE_PAWS_PHONE)} /* invoices need the desktop's sandboxed PDF reader */
          attachment={
            attachment.kind === "none" || attachment.kind === "picking"
              ? null
              : attachment.kind === "checking"
                ? { label: "", state: "checking" }
                : { label: attachment.kind === "ready" ? attachment.label : attachment.line, state: attachment.kind }
          }
          onRemoveAttachment={() => void removeAttachment()}
          onPasteFile={refusePaste}
        />
        <ComposerOptions />
      </div>
      {!PHONE && <LocalModelDialog />}
      {dragging && (
        <div className={styles.dropHint} role="status">
          <Icon name="paperclip" size={28} />
          <p>Drop a PDF invoice to attach it</p>
        </div>
      )}
    </Panel>
  );
}
