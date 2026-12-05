import { useState, type FormEvent } from "react";
import { useNavigate } from "react-router";
import { Icon } from "@/components/Icon";
import { paths } from "../../flows";
import { useSecrets } from "../../secrets";
import { phraseError } from "../../validation";
import { SafetyChecklist, allChecked } from "../../components/SafetyChecklist";
import { WordInputGrid } from "../../components/WordGrid";
import { StepScreen } from "../../layout/StepScreen";
import { ANTI_SCAM_CHECKS, ANTI_SCAM_TIP } from "./antiScam";
import styles from "../../onboarding.module.css";

export function EnterPhrase() {
  const navigate = useNavigate();
  const secrets = useSecrets();
  const [count, setCount] = useState<12 | 24>(12);
  const [words, setWords] = useState<string[]>(() => Array(12).fill(""));
  const [masked, setMasked] = useState(true);
  const [checks, setChecks] = useState<boolean[]>([]);
  const [error, setError] = useState<string | null>(null);

  function resize(n: 12 | 24) {
    setCount(n);
    setWords((w) => Array.from({ length: n }, (_, i) => w[i] ?? ""));
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    const filled = words.filter(Boolean);
    const problem = phraseError(filled);
    if (problem) return setError(problem);
    secrets.set({ importSecret: filled.join(" ") });
    setWords(Array(count).fill(""));
    navigate(paths.import.pin);
  }

  return (
    <StepScreen flow="import" tip={ANTI_SCAM_TIP} title={`Enter your ${count} words`} onBack={() => navigate(paths.import.method)}>
      <form className={styles.stack} onSubmit={submit}>
        <div className={styles.row}>
          <button type="button" className={styles.back} onClick={() => setMasked((m) => !m)} aria-label={masked ? "Show words" : "Hide words"}>
            <Icon name={masked ? "eyeOff" : "eye"} size={20} /> {masked ? "Show" : "Hide"}
          </button>
          <button type="button" className={styles.link} onClick={() => resize(count === 12 ? 24 : 12)}>
            I have {count === 12 ? 24 : 12} words
          </button>
        </div>
        <WordInputGrid words={words} onChange={setWords} masked={masked} />
        <div className={styles.card}>
          <SafetyChecklist items={ANTI_SCAM_CHECKS} checked={checks} onChange={setChecks} />
        </div>
        {error && <p className={styles.error}>{error}</p>}
        <button className={styles.primary} disabled={!allChecked(ANTI_SCAM_CHECKS, checks) || words.some((w) => !w)}>
          Import wallet
        </button>
      </form>
    </StepScreen>
  );
}
