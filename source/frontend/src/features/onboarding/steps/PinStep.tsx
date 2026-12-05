import { useState, type FormEvent } from "react";
import { PinInput } from "@/components/PinInput";
import type { Flow } from "../flows";
import { isCompletePin } from "../validation";
import { StepScreen } from "../layout/StepScreen";
import styles from "../onboarding.module.css";

/** "Set a PIN" for both flows. The caller decides what happens with the PIN. */
export function PinStep(props: { flow: Flow; busy?: boolean; error?: string | null; onBack: () => void; onSubmit: (pin: string) => void | Promise<void> }) {
  const [pin, setPin] = useState("");
  const [confirm, setConfirm] = useState("");
  const mismatch = isCompletePin(confirm) && confirm !== pin;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!isCompletePin(pin) || pin !== confirm) return;
    await props.onSubmit(pin);
    setPin("");
    setConfirm("");
  }

  return (
    <StepScreen flow={props.flow} tip="This PIN is only for this wallet. You'll need it before every send, swap or payment." title="Set a PIN" onBack={props.onBack}>
      <form className={styles.stack} onSubmit={submit}>
        <PinInput label="PIN" value={pin} onChange={setPin} autoFocus />
        <PinInput label="Confirm PIN again" value={confirm} onChange={setConfirm} invalid={mismatch} />
        {mismatch && <p className={styles.error}>PINs do not match.</p>}
        {props.error && <p className={styles.error}>{props.error}</p>}
        <button className={styles.primary} disabled={props.busy || !isCompletePin(pin) || pin !== confirm}>
          {props.busy ? "Working…" : "Continue"}
        </button>
      </form>
    </StepScreen>
  );
}
