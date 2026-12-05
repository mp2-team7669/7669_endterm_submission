import { useNavigate } from "react-router";
import { ChoiceCard } from "@/components/ChoiceCard";
import { paths } from "../../flows";
import { useOnboarding } from "../../store";
import { StepScreen } from "../../layout/StepScreen";
import styles from "../../onboarding.module.css";

export function ImportMethod() {
  const navigate = useNavigate();
  const setImportKind = useOnboarding((s) => s.setImportKind);
  return (
    <StepScreen flow="import" backTitle="Import wallet/account" tip="You can add more wallets later." title="How do you want to import?" onBack={() => navigate(paths.import.name)}>
      <div className={`${styles.stack} ${styles.choices}`}>
        <ChoiceCard
          title="With 12 words"
          onClick={() => {
            setImportKind("mnemonic");
            navigate(paths.import.phrase);
          }}
        />
        <ChoiceCard
          title="With a private key"
          onClick={() => {
            setImportKind("privateKey");
            navigate(paths.import.key);
          }}
        />
      </div>
    </StepScreen>
  );
}
