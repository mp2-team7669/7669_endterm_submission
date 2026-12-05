import { useNavigate } from "react-router";
import { StepScreen } from "../layout/StepScreen";
import styles from "../onboarding.module.css";

/** Placeholder: the backend has no hardware-wallet support yet (Figma: Hardware / 01–03c). */
export function Hardware() {
  const navigate = useNavigate();
  return (
    <StepScreen backTitle="Hardware wallet" tip="Your keys stay on the device, and PAWS only sees your address." title="Coming soon" onBack={() => navigate(-1)}>
      <p className={styles.muted}>Ledger and Trezor support isn't built yet. Create or import a wallet for now.</p>
      <button className={styles.primary} onClick={() => navigate(-1)}>
        Back
      </button>
    </StepScreen>
  );
}
