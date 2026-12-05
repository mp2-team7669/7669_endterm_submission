import { Navigate, useNavigate } from "react-router";
import { paths } from "../../flows";
import { useOnboarding } from "../../store";
import { useSecrets } from "../../secrets";
import { PinStep } from "../PinStep";

/** Keeps the PIN in the in-memory holder; "Setting things up" does the import. */
export function ImportPin() {
  const navigate = useNavigate();
  const secrets = useSecrets();
  const importKind = useOnboarding((s) => s.importKind);
  const back = importKind === "mnemonic" ? paths.import.phrase : paths.import.key;
  if (!secrets.get().importSecret) return <Navigate to={back} replace />;

  return (
    <PinStep
      flow="import"
      onBack={() => {
        secrets.clear();
        navigate(back);
      }}
      onSubmit={(pin) => {
        secrets.set({ pin });
        navigate(paths.import.settingUp, { replace: true });
      }}
    />
  );
}
