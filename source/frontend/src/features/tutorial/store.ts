// @pipeline ui
/**
 * The home-screen tour's state: which step is showing (null = closed), and a localStorage flag ("pending" after a
 * new wallet's onboarding, "seen" once it has run) so it starts on its own only once. The flag is a UI hint, never
 * a secret; storage can be missing (private mode, tests), so every access is guarded.
 */
import { create } from "zustand";
import { STEPS } from "./steps";

export const STEP_COUNT = STEPS.length;
const KEY = "paws.tutorial";

function readFlag(): string | null {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null;
  }
}

function writeFlag(value: "pending" | "seen") {
  try {
    localStorage.setItem(KEY, value);
  } catch {
    // no storage: the tour just won't auto-start next time
  }
}

interface TutorialState {
  /** 0-based step, or null when closed. */
  step: number | null;
  next: () => void;
  back: () => void;
  close: () => void;
}

export const useTutorialStore = create<TutorialState>()((set) => ({
  step: null,
  next: () =>
    set((s) => ({
      step: s.step === null || s.step >= STEP_COUNT - 1 ? null : s.step + 1,
    })),
  back: () =>
    set((s) => ({ step: s.step === null ? null : Math.max(0, s.step - 1) })),
  close: () => set({ step: null }),
}));

/** Help → Tutorial: from step 1, any time. */
export function startTutorial() {
  writeFlag("seen");
  useTutorialStore.setState({ step: 0 });
}

/** A new wallet finished onboarding: the next homepage starts the tour once. */
export function markTutorialPending() {
  writeFlag("pending");
}

/** Starts the tour if it is pending; returns whether it did. */
export function autoStartTutorial(): boolean {
  if (readFlag() !== "pending") return false;
  startTutorial();
  return true;
}
