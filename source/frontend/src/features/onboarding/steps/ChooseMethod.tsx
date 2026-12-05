import { useEffect, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { HOME_PATH } from "@/app/navigation";
import { ChoiceCard } from "@/components/ChoiceCard";
import { ImportIcon, PlusIcon } from "@/components/icons";
import { paths } from "../flows";
import { useOnboarding } from "../store";
import { PHONE, StepScreen } from "../layout/StepScreen";
import styles from "../onboarding.module.css";

const choices = [
  // Line icons in currentColor, so all three match and turn white on the selected card.
  { id: "create", icon: <PlusIcon size={22} />, title: "Create a new wallet", to: paths.create.name },
  { id: "import", icon: <ImportIcon size={22} />, title: "Import wallet/account", to: paths.import.name },
] as const;

/**
 * First run (`paths.start`, step 2 of "Getting started") or "Add a wallet" (`paths.add`, once a wallet exists). The
 * add screen's back returns to where it was opened (the `from` navigation state), never into first-run onboarding.
 */
export function ChooseMethod({ adding = false }: { adding?: boolean }) {
  const navigate = useNavigate();
  const state: unknown = useLocation().state;
  const from = typeof state === "object" && state !== null && "from" in state && typeof state.from === "string" ? state.from : null;
  const { addFrom, setAddFrom } = useOnboarding();
  useEffect(() => {
    if (adding) setAddFrom(from ?? addFrom ?? HOME_PATH);
    else setAddFrom(null);
  }, [adding, from, addFrom, setAddFrom]);
  const [picked, setPicked] = useState<(typeof choices)[number]["id"] | null>(null);
  const target = choices.find((c) => c.id === picked)?.to;

  return (
    <StepScreen
      {...(adding ? { backTitle: "Add a wallet" } : { flow: "start" as const })}
      tip="You can add more wallets later."
      title={adding ? "Create or import a wallet" : "How do you want to start?"}
      onBack={() => navigate(adding ? (from ?? addFrom ?? HOME_PATH) : paths.welcome)}
    >
      {/* First run: back skips the device-password step: once a password is set it forwards straight here again. */}
      <div className={`${styles.stack} ${styles.choices}`}>
        {choices.map((c) => (
          <ChoiceCard key={c.id} icon={PHONE ? undefined : c.icon} title={c.title} selected={picked === c.id} onClick={() => setPicked(c.id)} />
        ))}
      </div>
      <button className={styles.primary} disabled={!target} onClick={() => target && navigate(target)}>
        Continue
      </button>
    </StepScreen>
  );
}
