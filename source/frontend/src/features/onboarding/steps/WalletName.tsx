import { type FormEvent } from "react";
import { useNavigate } from "react-router";
import { paths, startPath } from "../flows";
import { useOnboarding } from "../store";
import { walletNameError } from "../validation";
import { StepScreen } from "../layout/StepScreen";
import styles from "../onboarding.module.css";

/** Step 1 of both create and import. */
export function WalletName({ flow }: { flow: "create" | "import" }) {
  const navigate = useNavigate();
  const { walletName, setWalletName, setFlow, addFrom } = useOnboarding();
  const error = walletName ? walletNameError(walletName) : null;

  function submit(e: FormEvent) {
    e.preventDefault();
    if (walletNameError(walletName)) return;
    setFlow(flow);
    navigate(flow === "create" ? paths.create.pin : paths.import.method);
  }

  return (
    <StepScreen flow={flow} tip="You can rename it any time in Accounts & Wallets." title="Name your wallet" onBack={() => navigate(startPath(addFrom !== null))}>
      <form className={styles.stack} onSubmit={submit}>
        <input className={styles.textInput} autoFocus placeholder="my-wallet" value={walletName} onChange={(e) => setWalletName(e.target.value.trim())} aria-invalid={!!error} />
        {error && <p className={styles.error}>{error}</p>}
        <button className={styles.primary} disabled={!!walletNameError(walletName)}>
          Continue
        </button>
      </form>
    </StepScreen>
  );
}
