// @pipeline zkapi-payment
import { create } from "zustand";
import { AI_AGENTS_PATH, MAX_PRIVACY_PATH } from "@/app/navigation";

export type SettingsSection = "display" | "safety" | "agent" | "privacy" | "aiFallback" | "zkapi" | "models" | "notifications" | "password" | "phrase";

interface SectionRequestState {
  /** The section the next Settings screen opens on (a link from the chat or the model picker). */
  section: SettingsSection | null;
  /** Bumped after every AI reply: the AI balance view reloads. */
  replies: number;
  take: () => SettingsSection | null;
  replied: () => void;
}

export const useSectionRequestStore = create<SectionRequestState>()((set, get) => ({
  section: null,
  replies: 0,
  take: () => {
    const section = get().section;
    if (section) set({ section: null });
    return section;
  },
  replied: () => set((s) => ({ replies: s.replies + 1 })),
}));

/** Opens Settings on a section: "zkapi" is the AI balance, "aiFallback" the user's own AI keys. */
export function openSettingsSection(section: SettingsSection): void {
  // Local models and the privacy switches live on Privacy → Max privacy, not in Settings.
  if (section === "models" || section === "privacy") {
    window.location.hash = import.meta.env.VITE_PAWS_PHONE ? "/m/privacy/max" : MAX_PRIVACY_PATH;
    return;
  }
  useSectionRequestStore.setState({ section });
  // Hash routes: the desktop's /settings, the phone's /m/settings. Same page again: the request is read on mount only.
  // The desktop's AI balance lives on the AI agents page, not in Settings.
  const path = import.meta.env.VITE_PAWS_PHONE ? "/m/settings" : section === "zkapi" ? AI_AGENTS_PATH : "/settings";
  if (window.location.hash === `#${path}`) window.location.reload();
  else window.location.hash = path;
}

/** The chat tells the AI balance view that a reply just finished (the balance may have moved). */
export const noteAiReply = (): void => useSectionRequestStore.getState().replied();
