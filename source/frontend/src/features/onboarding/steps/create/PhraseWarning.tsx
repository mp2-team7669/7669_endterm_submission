import { useState } from "react";
import { Navigate, useNavigate } from "react-router";
import { paths } from "../../flows";
import { useOnboarding } from "../../store";
import { StepScreen } from "../../layout/StepScreen";
import styles from "../../onboarding.module.css";

/** Mittens' tip; a module constant so useMascotTip sees the same node every render. */
const TIP = (
  <p>
    <strong>These 12 words are the master key to your wallet.</strong> Write them on paper. Anyone with them can take your funds, and PAWS can't recover them.
  </p>
);

export function PhraseWarning() {
  const navigate = useNavigate();
  const wallet = useOnboarding((s) => s.wallet);
  const [ok, setOk] = useState(false);
  if (!wallet) return <Navigate to={paths.create.name} replace />;

  return (
    // The wallet exists now, so there is no way back to the PIN step.
    <StepScreen flow="create" noBack tip={TIP} title="Before you see your 12 words">
      <ul className={styles.warningList}>
        <li>
          <span>Anyone who has these words can access your wallet.</span>
        </li>
        <li>
          <span>
            Mittens will <strong>never</strong> ask for them, even in chat.
          </span>
        </li>
        <li>
          <span>
            If you lose them, there's <strong>no way</strong> to get your wallet back.
          </span>
        </li>
      </ul>
      <label className={`${styles.check} ${styles.checkLarge}`}>
        <input type="checkbox" checked={ok} onChange={(e) => setOk(e.target.checked)} />
        Got it. No one can see my screen right now.
      </label>
      <button className={styles.primary} disabled={!ok} onClick={() => navigate(paths.create.phrase)}>
        Show my words
      </button>
    </StepScreen>
  );
}
