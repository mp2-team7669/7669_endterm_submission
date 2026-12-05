import { create } from "zustand";
import { getLlmStatus } from "@/lib/backend";
import { onBackendEvent } from "@/lib/backendEvents";
import { renewConnection } from "@/lib/llmChoice";

/**
 * The PAWS node's paid connection, as the sidecar reports it (`backend://llm-connection`, backend/src/llm/routstr.ts):
 * opening one takes about a minute over Tor, so the composer shows where it stands (ConnectionStatus) and a message
 * sent meanwhile says it is waiting for it, instead of the chat looking frozen. Typing is never blocked: a reply built
 * by code needs no model, and a message that needs one goes out as soon as the connection is up.
 */
export type ConnectionPhase = "closed" | "opening" | "open" | "failed";

interface LlmConnectionState {
  phase: ConnectionPhase;
  /** When the current connection started opening (Date.now()), while it is opening. */
  since: number | null;
  /** The app asked for a renewal (llm-renew): the next closed/opening is that, not the user's doing. */
  renewing: boolean;
  set: (state: unknown, now?: number) => void;
  renew: () => void;
}

export const useLlmConnectionStore = create<LlmConnectionState>()((set) => ({
  phase: "closed",
  since: null,
  renewing: false,
  // Anything unexpected reads as closed: the status never claims a connection it wasn't told about.
  set: (state, now = Date.now()) =>
    set((s) => {
      if (state === "opening") return { phase: "opening", since: s.phase === "opening" ? s.since : now };
      if (state === "open") return { phase: "open", since: null, renewing: false };
      if (state === "failed" || state === "node_failed") return { phase: "failed", since: null, renewing: false };
      return { phase: "closed", since: null };
    }),
  renew: () => set({ renewing: true }),
}));

let listening = false;

/** Starts listening once, for the app's lifetime (events arrive whether or not a chat is on screen). */
export function listenToLlmConnection(): void {
  if (listening || typeof window === "undefined") return;
  listening = true;
  onBackendEvent("llm-connection", (data) => {
    const state = typeof data === "object" && data !== null && "state" in data ? data.state : null;
    useLlmConnectionStore.getState().set(state);
  });
  onBackendEvent("llm-renew", () => {
    if (renewConnection()) useLlmConnectionStore.getState().renew();
  });
  // Where it stands now (a connection opened before this window listened).
  getLlmStatus().then(
    (s) => useLlmConnectionStore.getState().set(s.node.connection),
    () => {},
  );
}
