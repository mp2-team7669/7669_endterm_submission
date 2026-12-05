import { Navigate, useNavigate } from "react-router";
import { createWallet } from "../../api";
import { paths } from "../../flows";
import { useOnboarding } from "../../store";
import { useAction } from "../../useAction";
import { PinStep } from "../PinStep";

/**
 * Create step 2: wallet.create (needs the PIN). The PIN is not kept; step 4 asks for it again to show the words.
 */
export function CreatePin() {
  const navigate = useNavigate();
  const { walletName, wallet, setWallet } = useOnboarding();
  const { busy, error, run } = useAction();
  // Already made (e.g. Back from the next screen): making it again would fail with "already exists".
  if (wallet?.name === walletName) return <Navigate to={paths.create.warning} replace />;

  return (
    <PinStep
      flow="create"
      busy={busy}
      error={error}
      onBack={() => navigate(paths.create.name)}
      onSubmit={async (pin) => {
        const made = await run(async () => {
          const w = await createWallet(walletName, pin);
          setWallet(w); // last: it re-renders this screen into the redirect above
          return w;
        });
        if (made) navigate(paths.create.warning, { replace: true });
      }}
    />
  );
}
