import { useState, type FormEvent } from "react";
import { useNavigate } from "react-router";
import { PasswordField } from "@/components/PasswordField";
import { paths } from "../../flows";
import { useSecrets } from "../../secrets";
import { privateKeyError } from "../../validation";
import { SafetyChecklist, allChecked } from "../../components/SafetyChecklist";
import { StepScreen } from "../../layout/StepScreen";
import { ANTI_SCAM_TIP } from "./antiScam";
import styles from "../../onboarding.module.css";
import { COMPUTER } from "@/lib/phone";

const KEY_CHECKS = ["I know Mittens will never ask for it."];

export function EnterPrivateKey() {
  const navigate = useNavigate();
  const secrets = useSecrets();
  const [key, setKey] = useState("");
  const [checks, setChecks] = useState<boolean[]>([]);
  const error = key ? privateKeyError(key) : null;

  function submit(e: FormEvent) {
    e.preventDefault();
    if (privateKeyError(key)) return;
    secrets.set({ importSecret: key.trim() });
    setKey("");
    navigate(paths.import.pin);
  }

  return (
    <StepScreen flow="import" tip={ANTI_SCAM_TIP} title="Enter your private key" onBack={() => navigate(paths.import.method)}>
      <form className={styles.stack} onSubmit={submit}>
        <PasswordField label="Private key" placeholder="64 hex characters, 0x optional" value={key} onChange={setKey} autoFocus invalid={!!error} />
        {error ? <p className={styles.error}>{error}</p> : <p className={styles.muted}>A private key gives exactly one account. It's encrypted with your PIN and never leaves this {COMPUTER}.</p>}
        <SafetyChecklist items={KEY_CHECKS} checked={checks} onChange={setChecks} />
        <button className={styles.primary} disabled={!!privateKeyError(key) || !allChecked(KEY_CHECKS, checks)}>
          Import wallet
        </button>
      </form>
    </StepScreen>
  );
}
