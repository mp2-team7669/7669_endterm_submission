import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { Outlet } from "react-router";
import { SecretsProvider } from "../secrets";
import { MascotPanel } from "./MascotPanel";
import styles from "../onboarding.module.css";

/** Lets each step put its tip in the mascot's speech bubble. */
const TipCtx = createContext<(tip: ReactNode) => void>(() => {});

/** A rich tip (JSX) must be a stable constant, or the effect re-runs on every render. */
export function useMascotTip(tip: ReactNode) {
  const setTip = useContext(TipCtx);
  useEffect(() => setTip(tip), [setTip, tip]);
}

/** Two panes: mascot with the current step's tip on the left, the step on the right. */
export function OnboardingLayout() {
  const [tip, setTip] = useState<ReactNode>(null);
  return (
    <SecretsProvider>
      <TipCtx.Provider value={setTip}>
        <div className={styles.shell}>
          <MascotPanel tip={tip} />
          <main className={styles.stepPane}>
            <Outlet />
          </main>
        </div>
      </TipCtx.Provider>
    </SecretsProvider>
  );
}

/** The first screen ("Before we begin") is a single centred column, without the mascot pane. */
export function CenteredLayout() {
  return (
    <SecretsProvider>
      <div className={styles.centered}>
        <Outlet />
      </div>
    </SecretsProvider>
  );
}
