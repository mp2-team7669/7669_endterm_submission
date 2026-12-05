import { useState, type FormEvent } from "react";
import { Navigate, useNavigate } from "react-router";
import { markPhraseVerified } from "../../api";
import { paths } from "../../flows";
import { useOnboarding } from "../../store";
import { useSecrets } from "../../secrets";
import { StepScreen } from "../../layout/StepScreen";
import styles from "../../onboarding.module.css";

/** `count` distinct random positions (1-based) out of `of`, sorted. */
function pickPositions(count: number, of: number): number[] {
  const all = Array.from({ length: of }, (_, i) => i + 1);
  for (let i = all.length - 1; i > 0; i--) {
    const j = crypto.getRandomValues(new Uint32Array(1))[0]! % (i + 1);
    [all[i], all[j]] = [all[j]!, all[i]!];
  }
  return all.slice(0, count).sort((a, b) => a - b);
}

/** "Quick check": compares three of the words held from wallet.showPhrase. */
export function VerifyPhrase() {
  const navigate = useNavigate();
  const secrets = useSecrets();
  const { wallet, setPhraseVerified } = useOnboarding();
  const [words] = useState(() => secrets.get().words);
  const [positions] = useState(() => pickPositions(3, words?.length ?? 12));
  const [answers, setAnswers] = useState<Record<number, string>>({});
  const [error, setError] = useState<string | null>(null);
  if (!wallet) return <Navigate to={paths.create.name} replace />;
  if (!words) return <Navigate to={paths.create.phrase} replace />;

  async function finish() {
    setPhraseVerified(true);
    secrets.set({ words: null });
    await markPhraseVerified(wallet!.name, true).catch(() => {}); // local data may still be locked; Ready shows the state anyway
    navigate(paths.ready, { replace: true });
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    const ok = positions.every((p) => answers[p] === words![p - 1]);
    if (!ok) return setError("That doesn't match. Check your paper and try again.");
    void finish();
  }

  return (
    <StepScreen flow="create" tip="Make sure you have the 12 words safe." title="Quick check" onBack={() => navigate(paths.create.phrase)}>
      <form className={styles.stack} onSubmit={submit}>
        {positions.map((p) => (
          <label key={p} className={styles.stack} style={{ gap: 4 }}>
            <span className={styles.fieldLabel}>Word {p}</span>
            <input
              className={`${styles.textInput} ${styles.mono}`}
              autoComplete="off"
              spellCheck={false}
              autoCorrect="off"
              autoCapitalize="off"
              placeholder="Enter word"
              value={answers[p] ?? ""}
              onChange={(e) => {
                setError(null);
                setAnswers((a) => ({ ...a, [p]: e.target.value.trim().toLowerCase() }));
              }}
            />
          </label>
        ))}
        {error && <p className={styles.error}>{error}</p>}
        <button className={styles.primary} disabled={positions.some((p) => !answers[p])}>
          Confirm
        </button>
      </form>
    </StepScreen>
  );
}
