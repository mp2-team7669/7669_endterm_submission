import { createContext, useContext, useEffect, useRef, type ReactNode } from "react";

/**
 * Holds secrets that must survive a screen change inside onboarding:
 * - import: phrase/key entered on one screen, PIN on the next, used on "Setting things up";
 * - create: the new wallet's words (from wallet.showPhrase), shown on one screen and checked on the next.
 * A ref, not state: nothing re-renders with it and it never reaches React DevTools state.
 * Cleared after use and when the onboarding layout unmounts.
 */
interface Secrets {
  importSecret: string | null;
  pin: string | null;
  words: string[] | null;
}

interface SecretsApi {
  get: () => Readonly<Secrets>;
  set: (s: Partial<Secrets>) => void;
  clear: () => void;
}

const Ctx = createContext<SecretsApi | null>(null);

export function SecretsProvider({ children }: { children: ReactNode }) {
  const ref = useRef<Secrets>({ importSecret: null, pin: null, words: null });
  const api = useRef<SecretsApi>({
    get: () => ref.current,
    set: (s) => {
      ref.current = { ...ref.current, ...s };
    },
    clear: () => {
      ref.current = { importSecret: null, pin: null, words: null };
    },
  }).current;

  useEffect(() => api.clear, [api]);
  return <Ctx.Provider value={api}>{children}</Ctx.Provider>;
}

export function useSecrets(): SecretsApi {
  const api = useContext(Ctx);
  if (!api) throw new Error("useSecrets must be used inside <SecretsProvider>");
  return api;
}
