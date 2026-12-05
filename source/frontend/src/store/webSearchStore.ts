import { create } from "zustand";

/** The services a Settings key can be for, and the keyless ones (backend/src/web/search.ts; the sidecar checks both). */
export type KeyedProvider = "tavily" | "exa" | "firecrawl";
export type KeylessProvider = "duckduckgo" | "wikipedia" | "marginalia";
/** What the user allowed: "keyed" is whichever service their Settings key is for. */
export type SearchChoice = "keyed" | KeylessProvider;

export const KEYED_LABELS: Record<KeyedProvider, string> = { tavily: "Tavily", exa: "Exa", firecrawl: "Firecrawl" };
export const KEYLESS_LABELS: Record<KeylessProvider, string> = { duckduckgo: "DuckDuckGo", wikipedia: "Wikipedia", marginalia: "Marginalia" };

export interface SearchQuestion {
  /** The checked query that would leave the device. */
  query: string;
  /** The service of the Settings key, or null when none is set. */
  keyed: KeyedProvider | null;
}

interface WebSearchState {
  question: SearchQuestion | null;
  sessionId: string | null;
  /** The answer kept for the chat session (null: the user cancelled, forgotten at their next message). */
  remembered: { sessionId: string | null; choice: SearchChoice | null } | null;
  setSessionId: (sessionId: string | null) => void;
  clearDeclined: () => void;
  /** Resolves with the session's answer, or opens the dialog. Only one question at a time. */
  ask: (q: SearchQuestion) => Promise<SearchChoice | null>;
  answer: (choice: SearchChoice | null) => void;
}

let resolver: ((choice: SearchChoice | null) => void) | null = null;
let inFlight: Promise<SearchChoice | null> | null = null;

/** Asked before a web search leaves the device: the user's keyed provider, a keyless one, or nothing. Once per chat session. */
export const useWebSearchStore = create<WebSearchState>()((set, get) => ({
  question: null,
  sessionId: null,
  remembered: null,
  setSessionId: (sessionId) => set((s) => (s.sessionId === sessionId ? s : { sessionId, remembered: null })),
  clearDeclined: () => set((s) => (s.remembered && s.remembered.choice === null ? { remembered: null } : s)),
  ask: (q) => {
    const { sessionId, remembered } = get();
    const known = remembered && remembered.sessionId === sessionId ? remembered : null;
    // a remembered "keyed" whose key has since been cleared asks again
    if (known && !(known.choice === "keyed" && !q.keyed)) return Promise.resolve(known.choice);
    inFlight ??= new Promise<SearchChoice | null>((resolve) => {
      resolver = resolve;
      set({ question: q });
    }).finally(() => {
      inFlight = null;
    });
    return inFlight;
  },
  answer: (choice) => {
    resolver?.(choice);
    resolver = null;
    set((s) => ({ question: null, remembered: { sessionId: s.sessionId, choice } }));
  },
}));
