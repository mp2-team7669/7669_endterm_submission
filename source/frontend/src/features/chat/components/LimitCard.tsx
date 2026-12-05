/**
 * A spending-limit change from chat ("set my spending limit to 0.02 ETH"): the wallet and the change,
 * then Cancel / Enter PIN. The PIN dialog (features/actions PinApproval) sends the PIN straight to Rust,
 * which signs the new limit with the wallet's key; a wrong PIN keeps the dialog open with Rust's message.
 * A raise also asks for the device password first (Rust refuses a raise with the PIN alone, postmortem
 * R-021). The PIN and password are never stored or given to the agent. Text is rendered as text.
 */
import { useState } from "react";
import { Icon } from "@/components/Icon";
import { PasswordField } from "@/components/PasswordField";
import { PinApproval } from "@/features/actions";
import { useChatStore } from "../store";
import type { LimitCardEntry } from "../types";
import { MittensRow } from "./MessageRow";
import styles from "./ContactCard.module.css";

export function LimitCard({ entry }: { entry: LimitCardEntry }) {
  const saveLimit = useChatStore((s) => s.saveLimit);
  const dismissLimit = useChatStore((s) => s.dismissLimit);
  const [pinOpen, setPinOpen] = useState(false);
  const [password, setPassword] = useState("");
  const pending = entry.status === "pending";
  const raise = Number(entry.toEth) > Number(entry.fromEth);

  return (
    <MittensRow>
      <section className={styles.card} data-status={entry.status} aria-label="Change your spending limit?">
        <header className={styles.header}>
          <span className={styles.icon} aria-hidden="true">
            <Icon name="lock" size={16} />
          </span>
          <span className={styles.kicker}>Change your spending limit?</span>
        </header>
        <span className={styles.label}>Wallet</span>
        <p className={styles.address}>{entry.wallet}</p>
        <span className={styles.label}>Most one send can move</span>
        <p className={styles.address}>
          {entry.fromEth} → {entry.toEth} ETH
        </p>

        {pending && entry.bigRaise && (
          <p className={styles.warning} role="note">
            <Icon name="info" size={16} />
            <span>This is more than 10 times your current limit. Only continue if you meant it.</span>
          </p>
        )}

        {pending && (
          <>
            <p className={styles.hint}>
              {raise ? "A higher limit lets a single send move more, so it needs your device password as well as your PIN." : "A lower limit blocks larger sends. Your PIN signs the new limit."}
            </p>
            {raise && <PasswordField label="Device password" placeholder="Your device password" value={password} onChange={setPassword} />}
            <div className={styles.buttons}>
              <button type="button" className={styles.secondary} onClick={() => dismissLimit(entry.id)}>
                Cancel
              </button>
              <button type="button" className={styles.primary} disabled={raise && password === ""} onClick={() => setPinOpen(true)}>
                Enter PIN
              </button>
            </div>
          </>
        )}

        {!pending && (
          <p className={styles.result} data-ok={entry.status === "saved"} role="status">
            {entry.status === "saved" && <Icon name="check" size={16} />}
            <span>{entry.status === "dismissed" ? "Nothing changed." : entry.line}</span>
          </p>
        )}
      </section>
      <PinApproval
        open={pinOpen}
        summary={{ amount: `${entry.toEth} ETH`, caption: `New spending limit per transaction · ${entry.wallet}`, rows: [{ label: "Now", value: `${entry.fromEth} ETH` }] }}
        onApprove={async (pin) => {
          await saveLimit(entry.id, pin, raise ? password : undefined);
          setPassword("");
          setPinOpen(false);
        }}
        onCancel={() => setPinOpen(false)}
      />
    </MittensRow>
  );
}
