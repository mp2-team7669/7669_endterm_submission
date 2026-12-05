import { useEffect, useState, type ReactNode } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { Icon } from "@/components/Icon";
import { Panel } from "@/components/Panel";
import { SegmentedTabs } from "@/components/SegmentedTabs";
import { useCurrentAccount } from "@/features/wallet";
import { native } from "@/lib/backend";
import { parsePrivacySafetyRows, type SafetyPreference } from "../privacyMode";
import { PrivacyPoolsPanel } from "./PrivacyPoolsPanel";
import { SwitchRow } from "./SettingsPanel";
import { StealthPanel } from "./StealthPanel";
import styles from "./SettingsPanel.module.css";

type PrivacyTab = "stealth" | "pool";

const privacyTabs: { value: PrivacyTab; label: string }[] = [
  { value: "stealth", label: "Stealth addresses" },
  { value: "pool", label: "Privacy pool" },
];

export function PrivacyPageShell({
  title,
  onBack,
  headerExtra,
  children,
}: {
  title: string;
  onBack: () => void;
  headerExtra?: ReactNode;
  children: ReactNode;
}) {
  const desktopAvailable = isTauri();
  return (
    <Panel variant="menu" className={styles.panel} aria-label={title}>
      <div className={styles.header}>
        <button type="button" className={styles.back} onClick={onBack} aria-label="Back to home">
          <Icon name="back" size={24} strokeWidth={2.2} />
        </button>
        <h1 className={styles.title}>{title}</h1>
      </div>

      {headerExtra}

      <div className={styles.scroll}>
        <div className={styles.sectionBody}>
          {!desktopAvailable ? (
            <p className={styles.notice} role="status">
              Open the PAWS app to use {title}.
            </p>
          ) : (
            children
          )}
        </div>
      </div>
    </Panel>
  );
}

function StealthSection() {
  const desktopAvailable = isTauri();
  const { currentWallet, isMock } = useCurrentAccount();
  const [stealthPayments, setStealthPaymentsState] = useState(false);
  const [busy, setBusy] = useState(desktopAvailable);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!desktopAvailable) return;
    let active = true;
    native<SafetyPreference[]>("safety_prefs_get")
      .then((rows) => {
        if (!active) return;
        setStealthPaymentsState(parsePrivacySafetyRows(rows).stealthPayments);
      })
      .catch((reason: unknown) => {
        if (active) setError(reason instanceof Error ? reason.message : "Unable to load stealth address settings.");
      })
      .finally(() => {
        if (active) setBusy(false);
      });
    return () => {
      active = false;
    };
  }, [desktopAvailable]);

  async function setStealthPayments(on: boolean) {
    setBusy(true);
    setError("");
    try {
      await native<SafetyPreference>("safety_prefs_set", {
        key: "stealth_payments",
        valueJson: JSON.stringify(on),
        source: "settings",
      });
      setStealthPaymentsState(on);
    } catch (reason: unknown) {
      setError(reason instanceof Error ? reason.message : "Unable to save the Stealth payments setting.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      {error && (
        <p className={styles.error} role="alert">
          {error}
        </p>
      )}
      <SwitchRow
        label="Stealth payments"
        help="Batch payments to saved contacts go to a fresh one-time address, so they can't be linked to the contact's main address. The contact must have registered one."
        checked={stealthPayments}
        onChange={(on) => void setStealthPayments(on)}
        disabled={busy}
        privacy
      />
      {!isMock && currentWallet ? (
        <StealthPanel
          wallet={currentWallet.id ?? currentWallet.name}
          ownAccounts={currentWallet.accounts.map((a) => ({ name: a.name, address: a.address }))}
        />
      ) : (
        <p className={styles.notice} role="status">
          Open a wallet to manage stealth addresses.
        </p>
      )}
    </>
  );
}

function PoolSection() {
  const { currentWallet, isMock } = useCurrentAccount();
  return !isMock && currentWallet ? (
    <PrivacyPoolsPanel wallet={currentWallet.id ?? currentWallet.name} />
  ) : (
    <p className={styles.notice} role="status">
      Open a wallet to use Private pool.
    </p>
  );
}

/** Dedicated page: Menu -> Privacy -> Stealth addresses. */
export function StealthAddressesPanel({ onBack }: { onBack: () => void }) {
  return (
    <PrivacyPageShell title="Stealth addresses" onBack={onBack}>
      <StealthSection />
    </PrivacyPageShell>
  );
}

/** Dedicated page: Menu -> Privacy -> Private pool. */
export function PrivatePoolPanel({ onBack }: { onBack: () => void }) {
  return (
    <PrivacyPageShell title="Private pool" onBack={onBack}>
      <PoolSection />
    </PrivacyPageShell>
  );
}

/** Legacy `/privacy` fallback showing both tabs. */
export function PrivacyToolsPanel({ onBack, initialTab = "stealth" }: { onBack: () => void; initialTab?: PrivacyTab }) {
  const [tab, setTab] = useState<PrivacyTab>(initialTab);

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);

  return (
    <PrivacyPageShell
      title="Privacy"
      onBack={onBack}
      headerExtra={
        <SegmentedTabs
          idPrefix="privacy"
          label="Privacy tools"
          value={tab}
          onChange={setTab}
          tabs={privacyTabs}
        />
      }
    >
      {tab === "stealth" ? <StealthSection /> : <PoolSection />}
    </PrivacyPageShell>
  );
}
