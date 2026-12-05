import { create } from "zustand";
import type { WalletView } from "@/lib/backend";

/**
 * Non-secret onboarding draft. Recovery phrases, private keys and PINs never go here:
 * they live in the in-memory holder from secrets.tsx, which is wiped when onboarding unmounts.
 */
export interface OnboardingPrefs {
  termsAccepted: boolean;
  notifications: boolean;
  language: string;
}

interface OnboardingState {
  prefs: OnboardingPrefs;
  flow: "create" | "import" | null;
  walletName: string;
  importKind: "mnemonic" | "privateKey";
  phraseVerified: boolean;
  /** The wallet once wallet.create / wallet.import succeeded. */
  wallet: WalletView | null;
  /** Set when the user came from "Add a wallet": the screen it was opened from, where its back button returns. */
  addFrom: string | null;

  setPrefs: (p: Partial<OnboardingPrefs>) => void;
  setFlow: (flow: "create" | "import") => void;
  setWalletName: (name: string) => void;
  setImportKind: (kind: "mnemonic" | "privateKey") => void;
  setPhraseVerified: (v: boolean) => void;
  setWallet: (w: WalletView | null) => void;
  setAddFrom: (from: string | null) => void;
  reset: () => void;
}

const initial = {
  prefs: { termsAccepted: false, notifications: true, language: "en" },
  flow: null,
  walletName: "",
  importKind: "mnemonic" as const,
  phraseVerified: false,
  wallet: null,
  addFrom: null,
};

export const useOnboarding = create<OnboardingState>()((set) => ({
  ...initial,
  setPrefs: (p) => set((s) => ({ prefs: { ...s.prefs, ...p } })),
  setFlow: (flow) => set({ flow }),
  setWalletName: (walletName) => set({ walletName }),
  setImportKind: (importKind) => set({ importKind }),
  setPhraseVerified: (phraseVerified) => set({ phraseVerified }),
  setWallet: (wallet) => set({ wallet }),
  setAddFrom: (addFrom) => set({ addFrom }),
  reset: () => set(initial),
}));
