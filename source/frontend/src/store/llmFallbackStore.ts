import { create } from "zustand";
import type { FallbackQuestions } from "@paws/core/llm/fallbackOrder";

/** Which step of the fallback order (@paws/core/llm/fallbackOrder) is being asked about, and why. */
export interface FallbackQuestion {
  kind: keyof FallbackQuestions;
  reason: string;
}

type Kind = FallbackQuestion["kind"];
/** The steps whose answer is kept for the whole chat session (main's "ask about OpenRouter once per session").
 *  The NEAR-key step keeps fallbackOrder's own one-minute memory only. */
const SESSION_KINDS: ReadonlySet<Kind> = new Set<Kind>(["openRouter"]);

interface LlmFallbackState {
  /** A question waiting for the user: allow the next step of the fallback order, or keep the error. */
  question: FallbackQuestion | null;
  /** Active chat session id; changing sessions forgets the remembered answers. */
  sessionId: string | null;
  /** The session's answers for SESSION_KINDS, so the user is asked about them at most once per session. */
  remembered: { sessionId: string | null; answers: Partial<Record<Kind, boolean>> } | null;
  setSessionId: (sessionId: string | null) => void;
  /** Forgets the "no" answers when the user sends a new message in the same session (a "yes" stays). */
  clearDeclined: () => void;
  /** Resolves with the session's remembered answer for this step, or opens the dialog. Only one question at a time. */
  ask: (q: FallbackQuestion) => Promise<boolean>;
  answer: (allow: boolean) => void;
}

let resolver: ((allow: boolean) => void) | null = null;
let inFlight: Promise<boolean> | null = null;

export const useLlmFallbackStore = create<LlmFallbackState>()((set, get) => ({
  question: null,
  sessionId: null,
  remembered: null,
  setSessionId: (sessionId) => set((s) => (s.sessionId === sessionId ? s : { sessionId, remembered: null })),
  clearDeclined: () =>
    set((s) => {
      if (!s.remembered) return s;
      const answers = Object.fromEntries(Object.entries(s.remembered.answers).filter(([, allow]) => allow));
      return { remembered: { ...s.remembered, answers } };
    }),
  ask: (q) => {
    const { sessionId, remembered } = get();
    const known = remembered && remembered.sessionId === sessionId ? remembered.answers[q.kind] : undefined;
    if (known !== undefined) return Promise.resolve(known);
    inFlight ??= new Promise<boolean>((resolve) => {
      resolver = resolve;
      set({ question: q });
    }).finally(() => {
      inFlight = null;
    });
    return inFlight;
  },
  answer: (allow) => {
    resolver?.(allow);
    resolver = null;
    set((s) => {
      const kind = s.question?.kind;
      if (!kind || !SESSION_KINDS.has(kind)) return { question: null };
      const answers = s.remembered && s.remembered.sessionId === s.sessionId ? s.remembered.answers : {};
      return { question: null, remembered: { sessionId: s.sessionId, answers: { ...answers, [kind]: allow } } };
    });
  },
}));
