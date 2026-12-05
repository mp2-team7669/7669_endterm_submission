import { useEffect, useRef, useState } from "react";
import { Navigate, useNavigate } from "react-router";
import { CopiedTag } from "@/components/CopiedTag";
import { LoadingOverlay } from "@/features/animations";
import { markTutorialPending } from "@/features/tutorial";
import { icons } from "@/lib/images";
import { startPath } from "../flows";
import { useOnboarding } from "../store";
import { useWalletUiStore } from "@/store/walletUiStore";
import { HOME_PATH } from "@/app/navigation";
import { StepScreen } from "../layout/StepScreen";
import styles from "../onboarding.module.css";

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

/** The opening chest plays between "Open my wallet" and the home screen: its 19.2 s sequence in about 7 s. */
const CHEST_SPEED = 2.8;
const CHEST_MS = 7_000;

/** "Your wallet's ready", with the unverified-phrase warning when the create flow skipped the check. */
export function Ready() {
  const navigate = useNavigate();
  const { wallet, flow, phraseVerified, reset, addFrom } = useOnboarding();
  const [copied, setCopied] = useState(false);
  const [opening, setOpening] = useState(false);
  // Set by "Open my wallet": reset() clears `wallet` before the route change lands, and the
  // redirect below must not send the user back to the start screen in that moment.
  const leaving = useRef(false);

  useEffect(() => {
    if (!opening) return;
    const t = window.setTimeout(() => {
      leaving.current = true;
      reset();
      // A new wallet finished onboarding here (create or import): the tutorial runs once on the homepage.
      markTutorialPending();
      navigate(HOME_PATH, { replace: true });
    }, CHEST_MS);
    return () => window.clearTimeout(t);
  }, [opening, navigate, reset]);

  if (!wallet) return leaving.current ? null : <Navigate to={startPath(addFrom !== null)} replace />;

  const address = wallet.accounts[0]?.address ?? "";
  const unverified = flow === "create" && !phraseVerified;

  async function copy() {
    await navigator.clipboard.writeText(address);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }

  return (
    <StepScreen backTitle="Wallet setup" noBack tip="I'm on the right of your home screen if you need me!">
      <div className={styles.success} aria-hidden>
        ✓
      </div>
      <h1 className={styles.title} style={{ textAlign: "center" }}>
        Your wallet's ready
      </h1>
      <div className={`${styles.card} ${styles.readyCard}`}>
        <strong>{wallet.name}</strong>
        <div className={styles.row} style={{ justifyContent: "flex-start" }}>
          <span className={styles.mono}>{short(address)}</span>
          <button type="button" className={styles.back} onClick={copy} aria-label="Copy address">
            <img src={icons.copy} alt="" className={styles.icon} />
          </button>
          {copied && <CopiedTag />}
        </div>
      </div>
      {unverified && <p className={styles.error}>You haven't checked your 12 words yet. You can do it from Settings.</p>}
      <button
        className={styles.primary}
        disabled={opening}
        onClick={() => {
          // Hand the new wallet's public info (name + accounts) to the home screen; it opens while the chest plays.
          useWalletUiStore.getState().openWallet({ name: wallet.name, kind: wallet.kind, accounts: wallet.accounts, agent: wallet.agent });
          setOpening(true);
        }}
      >
        Open my wallet
      </button>
      <LoadingOverlay open={opening} speed={CHEST_SPEED} />
    </StepScreen>
  );
}
