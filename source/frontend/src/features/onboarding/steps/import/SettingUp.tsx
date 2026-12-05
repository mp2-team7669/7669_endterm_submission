import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { balances, importWallet } from "../../api";
import { paths } from "../../flows";
import { useOnboarding } from "../../store";
import { useSecrets } from "../../secrets";
import { SetupProgress, type TaskState } from "../../components/SetupProgress";
import { StepScreen } from "../../layout/StepScreen";
import styles from "../../onboarding.module.css";
import { COMPUTER } from "@/lib/phone";

const LABELS = [`Locking your keys on this ${COMPUTER}`, "Finding your accounts", "Getting your balances"];

/** Runs the import with the secret + PIN from the holder, wipes them, then loads the first balance. */
export function SettingUp() {
  const navigate = useNavigate();
  const secrets = useSecrets();
  const { walletName, importKind, setWallet } = useOnboarding();
  const [states, setStates] = useState<TaskState[]>(["running", "pending", "pending"]);
  const [error, setError] = useState<string | null>(null);
  const started = useRef(false); // StrictMode runs effects twice; import only once

  const mark = (i: number, s: TaskState) => setStates((all) => all.map((x, k) => (k === i ? s : k === i + 1 && s === "done" ? "running" : x)));

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const { importSecret, pin } = secrets.get();
    secrets.clear();
    if (!importSecret || !pin) {
      navigate(paths.import.method, { replace: true });
      return;
    }

    void (async () => {
      try {
        const w = await importWallet(walletName, pin, importKind, importSecret);
        mark(0, "done");
        setWallet(w);
        mark(1, "done");
        const first = w.accounts[0]?.address;
        if (first) await balances(first).catch(() => null); // a slow RPC shouldn't block onboarding
        mark(2, "done");
        navigate(paths.ready, { replace: true });
      } catch (e) {
        mark(0, "failed");
        setError(e instanceof Error ? e.message : String(e));
      }
    })();
  }, []); // run once on mount

  return (
    <StepScreen flow="import" tip={`Your keys are locked with your password and stay on this ${COMPUTER}.`} title={error ? "Import failed" : "Setting things up…"} onBack={() => navigate(paths.import.method)}>
      <SetupProgress tasks={LABELS.map((label, i) => ({ label, state: states[i] ?? "pending" }))} />
      {error && (
        <>
          <p className={styles.error}>{error}</p>
          <button className={styles.primary} onClick={() => navigate(importKind === "mnemonic" ? paths.import.phrase : paths.import.key, { replace: true })}>
            Try again
          </button>
        </>
      )}
    </StepScreen>
  );
}
