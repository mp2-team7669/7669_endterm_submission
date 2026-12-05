import { useState, type FormEvent } from "react";
import { Navigate, useNavigate } from "react-router";
import { PinInput } from "@/components/PinInput";
import { revealPhrase } from "../../api";
import { paths } from "../../flows";
import { useOnboarding } from "../../store";
import { useSecrets } from "../../secrets";
import { isCompletePin } from "../../validation";
import { WordGrid } from "../../components/WordGrid";
import { StepScreen } from "../../layout/StepScreen";
import { useAction } from "../../useAction";
import styles from "../../onboarding.module.css";

/** What sits blurred under the PIN boxes before the words are read: nothing secret. */
const PLACEHOLDER = Array.from({ length: 12 }, () => "••••••");

/**
 * Step 4: the words stay blurred until the PIN is entered here, then wallet.showPhrase reads them.
 * Coming back from the check (step 5), the words are still held, so Show needs no PIN.
 */
export function ShowPhrase() {
  const navigate = useNavigate();
  const secrets = useSecrets();
  const wallet = useOnboarding((s) => s.wallet);
  const [words, setWords] = useState<string[] | null>(() => secrets.get().words);
  const [pin, setPin] = useState("");
  const [hidden, setHidden] = useState(true);
  const [written, setWritten] = useState(false);
  const { busy, error, run } = useAction();
  if (!wallet) return <Navigate to={paths.create.name} replace />;

  async function reveal(e: FormEvent) {
    e.preventDefault();
    const w = await run(() => revealPhrase(wallet!.name, pin));
    setPin("");
    if (w) {
      secrets.set({ words: w });
      setWords(w);
      setHidden(false);
    }
  }

  return (
    <StepScreen flow="create" tip="Writing on paper is safer than making a digital copy." title="Write these down" onBack={() => navigate(paths.create.warning)}>
      <div className={styles.row}>
        <span className={styles.muted}>{(words ?? PLACEHOLDER).length} words</span>
        {words && !hidden && (
          <button type="button" className={styles.link} onClick={() => setHidden(true)}>
            Hide
          </button>
        )}
      </div>
      <div className={styles.wordWrap}>
        <WordGrid words={words ?? PLACEHOLDER} hidden={hidden} />
        {!words ? (
          <form className={styles.revealPin} onSubmit={reveal}>
            <PinInput label="Enter PIN to see" value={pin} onChange={setPin} autoFocus invalid={Boolean(error)} />
            {error && <p className={styles.error}>{error}</p>}
            <button className={styles.primary} disabled={busy || !isCompletePin(pin)}>
              {busy ? "Opening…" : "Show"}
            </button>
          </form>
        ) : (
          hidden && (
            <button type="button" className={styles.revealButton} onClick={() => setHidden(false)}>
              Show
            </button>
          )
        )}
      </div>
      <label className={styles.check}>
        <input type="checkbox" checked={written} disabled={!words} onChange={(e) => setWritten(e.target.checked)} />
        I've written down all {(words ?? PLACEHOLDER).length}
      </label>
      <button className={styles.primary} disabled={!words || !written} onClick={() => navigate(paths.create.verify)}>
        Continue
      </button>
    </StepScreen>
  );
}
