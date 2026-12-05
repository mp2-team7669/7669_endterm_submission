// @pipeline zkapi-payment
import { useState, type FormEvent } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { Modal } from "@/components/Modal";
import { PinInput } from "@/components/PinInput";
import { useZkJobStore } from "@/features/settings/zkJob";
import { useCurrentAccount } from "@/features/wallet";
import { amountProblem, TierCards } from "./BuyCredits";
import { useCreditsStore } from "./creditsStore";
import { CREDITS_PER_ETH, CREDITS_PER_MESSAGE, creditsFor, ethToGwei, TIERS } from "./tiers";
import styles from "./CreditsModals.module.css";

type TierId = (typeof TIERS)[number]["id"];

/** The top-up dialog (Withdraw and Terminate live in the AI balance block, ZkapiSection, with their own PIN approval). */
export function CreditsModals() {
  const { topUp, closeModal } = useCreditsStore();
  return topUp ? <TopUpModal initialEth={topUp.eth} onClose={closeModal} /> : null;
}

function TopUpModal({ initialEth, onClose }: { initialEth: string | null; onClose: () => void }) {
  const { account, currentWallet } = useCurrentAccount();
  const { bought, used, addCredits } = useCreditsStore();
  const presetTier = TIERS.find((t) => t.eth === initialEth);
  const [step, setStep] = useState<"pick" | "pin" | "done">(initialEth ? "pin" : "pick");
  const [tierId, setTierId] = useState<TierId>(presetTier?.id ?? "regular");
  const [customEth, setCustomEth] = useState(initialEth && !presetTier ? initialEth : "");
  const [pin, setPin] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const payEth = customEth.trim() || (TIERS.find((t) => t.id === tierId) ?? TIERS[1]).eth;
  const gwei = ethToGwei(payEth);
  const problem = amountProblem(payEth);
  const creditsToAdd = creditsFor(Number(payEth));
  const remainingAfter = Math.max(0, bought - used);

  async function handlePinSubmit(e: FormEvent) {
    e.preventDefault();
    if (gwei === null || problem) return;
    if (!/^\d{4}$/.test(pin)) {
      setError("Enter your 4-digit PIN to confirm.");
      return;
    }
    setError("");
    if (isTauri() && currentWallet?.id) {
      setBusy(true);
      try {
        // Runs in the background once the PIN is right (ZkJobNotice shows it); the dialog closes now.
        await useZkJobStore.getState().start("deposit", currentWallet.id, pin, { amountGwei: gwei.toString() });
        onClose();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err)); // only the PIN check, or a step already running
      } finally {
        setBusy(false);
      }
      return;
    }
    addCredits(creditsToAdd);
    setStep("done");
  }

  return (
    <Modal open onClose={onClose} size="md" title={step === "done" ? `${creditsToAdd.toLocaleString("en-US")} credits added` : "Top up AI credits"}>
      {step === "pick" && (
        <div className={styles.body}>
          <p className={styles.lead}>Credits pay for NEAR AI, the private default. OpenRouter uses your own key, and local models are always free.</p>

          <TierCards
            selected={customEth.trim() ? undefined : tierId}
            onPick={(id) => {
              setTierId(id);
              setCustomEth("");
            }}
          />

          <div className={styles.boxRow}>
            <span>Custom amount</span>
            <div className={styles.customInputWrap}>
              <span>ETH</span>
              <input
                type="text"
                inputMode="decimal"
                placeholder="Enter amount"
                className={styles.customInput}
                value={customEth}
                onChange={(e) => setCustomEth(e.target.value)}
                aria-label="Custom ETH amount"
              />
            </div>
            <span className={styles.tierSub}>≈ {CREDITS_PER_ETH.toLocaleString("en-US")} credits per ETH</span>
          </div>
          {problem && (
            <p className={styles.error} role="alert">
              {problem}
            </p>
          )}

          <div className={styles.payRow}>
            <span>Pay with</span>
            <span className={styles.pillInfo}>{account?.balanceLabel ? `${account.balanceLabel} available` : "ETH"}</span>
          </div>

          <p className={styles.lead}>Unused credits never expire, and you can withdraw them any time.</p>

          <div className={styles.footer}>
            <button type="button" className={styles.cancelBtn} onClick={onClose}>
              Cancel
            </button>
            <button type="button" className={styles.primaryBtn} disabled={gwei === null || Boolean(problem)} onClick={() => setStep("pin")}>
              Continue · {payEth} ETH
            </button>
          </div>
        </div>
      )}

      {step === "pin" && (
        <form className={styles.body} onSubmit={(e) => void handlePinSubmit(e)}>
          <p className={styles.lead}>
            To pay {payEth} ETH for {creditsToAdd.toLocaleString("en-US")} credits, from this wallet&apos;s main account.
          </p>
          <PinInput value={pin} onChange={setPin} label="4-digit PIN" autoFocus invalid={Boolean(error)} />
          {(error || problem) && (
            <p className={styles.error} role="alert">
              {error || problem}
            </p>
          )}
          <div className={styles.footer}>
            <button type="button" className={styles.cancelBtn} onClick={() => setStep("pick")} disabled={busy}>
              Back
            </button>
            <button type="submit" className={styles.primaryBtn} disabled={busy || gwei === null || Boolean(problem)}>
              {busy ? "Checking your PIN…" : "Pay & add credits"}
            </button>
          </div>
        </form>
      )}

      {step === "done" && (
        <div className={styles.body}>
          <p className={styles.lead}>
            You now have {remainingAfter.toLocaleString("en-US")} credits. That’s about {Math.round(remainingAfter / CREDITS_PER_MESSAGE).toLocaleString("en-US")} messages with
            NEAR AI.
          </p>
          <div className={styles.footer}>
            <button type="button" className={styles.primaryBtn} onClick={onClose}>
              Done
            </button>
          </div>
        </div>
      )}
    </Modal>
  );
}
