/**
 * Menu → Privacy → Max privacy: the Maximum privacy switch and the options it turns on, in one place (they were spread
 * over Settings): local models, stealth payments and the light client.
 */
// @pipeline ui
import { useEffect, useState } from "react";
import { Icon } from "@/components/Icon";
import { native, setLightClientEnabled } from "@/lib/backend";
import { useAssistantStore } from "@/store/assistantStore";
import { useLayoutStore } from "@/store/layoutStore";
import {
  applyMaximumPrivacyPreferences,
  ensureMaxPrivacyOffOnLaunch,
  capturePreviousPrivacy,
  isMaximumPrivacy,
  parsePrivacySafetyRows,
  type PrivacySafetyView,
  type SafetyPreference,
} from "../privacyMode";
import { NO_ZKAPI } from "@/lib/phone";
import { Fold, PHONE } from "./Fold";
import { PrivacyPageShell } from "./PrivacyToolsPanel";
import { SwitchRow } from "./SettingsPanel";
import styles from "./SettingsPanel.module.css";

/** The page. `onOpenStealth` opens Privacy → Stealth addresses, where the user's own stealth address is managed. */
export function MaxPrivacyPanel({ onBack, onOpenStealth }: { onBack: () => void; onOpenStealth: () => void }) {
  return (
    <PrivacyPageShell title="Max privacy" onBack={onBack}>
      <MaxPrivacySettings onOpenStealth={onOpenStealth} />
    </PrivacyPageShell>
  );
}

function MaxPrivacySettings({ onOpenStealth }: { onOpenStealth: () => void }) {
  const [view, setView] = useState<PrivacySafetyView>({ fullAddress: false, warnNewRecipient: false, warnAboveWei: null, lightClient: true, stealthPayments: false });
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const setMaxPrivacy = useLayoutStore((state) => state.setMaxPrivacy);
  // The stored settings are read after this page opens; until then `view` is only a default, and must not flip the app out of Maximum privacy.
  const [privacyLoaded, setPrivacyLoaded] = useState(false);

  useEffect(() => {
    let active = true;
    void ensureMaxPrivacyOffOnLaunch()
      .then(() => native<SafetyPreference[]>("safety_prefs_get"))
      .then((rows) => {
        if (!active) return;
        const parsed = parsePrivacySafetyRows(rows);
        setView(parsed);
        setPrivacyLoaded(true);
        void setLightClientEnabled(parsed.lightClient).catch((reason: unknown) => {
          if (active) setError(reason instanceof Error ? reason.message : "Unable to configure the Light client.");
        });
      })
      .catch((reason: unknown) => {
        if (active) setError(reason instanceof Error ? reason.message : "Unable to load privacy settings.");
      })
      .finally(() => {
        if (active) setBusy(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const maximumPrivacy = isMaximumPrivacy(view);

  useEffect(() => {
    if (privacyLoaded) setMaxPrivacy(maximumPrivacy);
  }, [maximumPrivacy, privacyLoaded, setMaxPrivacy]);

  async function run(work: () => Promise<void>, failed: string) {
    setBusy(true);
    setError("");
    try {
      await work();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : failed);
    } finally {
      setBusy(false);
    }
  }

  const setMaximumPrivacy = (on: boolean) =>
    run(async () => {
      // Desktop: Max privacy also moves Mittens to a downloaded local model. The phone has no local models.
      if (on && !PHONE) {
        await useAssistantStore.getState().refreshModels();
        const latest = useAssistantStore.getState();
        const downloadedIds = new Set([...latest.downloaded, ...latest.models.filter((m) => m.downloaded).map((m) => m.id)]);
        const pick = latest.localModel && downloadedIds.has(latest.localModel) ? latest.localModel : Array.from(downloadedIds)[0];
        if (!pick) {
          // The download dialog (Mittens beside this page) finishes switching to Maximum privacy once a model is in.
          capturePreviousPrivacy(view);
          latest.openDownloads("No local model is downloaded yet. Download and configure a local model first to switch to Maximum privacy mode.", { forMaxPrivacy: true });
          return;
        }
        if (!(await latest.useLocal(pick))) {
          throw new Error(useAssistantStore.getState().localModelError ?? "Unable to configure the local model.");
        }
      }
      setView(await applyMaximumPrivacyPreferences(on, on ? view : undefined));
    }, "Unable to save maximum privacy.");

  const setPreference = (key: "light_client" | "stealth_payments", on: boolean) =>
    run(async () => {
      await native<SafetyPreference>("safety_prefs_set", { key, valueJson: JSON.stringify(on), source: "settings" });
      if (key === "light_client") await setLightClientEnabled(on);
      setView((current) => (key === "light_client" ? { ...current, lightClient: on } : { ...current, stealthPayments: on }));
    }, key === "light_client" ? "Unable to save the Light client setting." : "Unable to save the Stealth payments setting.");

  return (
    <>
      {error && (
        <p className={styles.error} role="alert">
          {error}
        </p>
      )}
      <p className={styles.sectionIntro}>
        One switch for the strictest setup: full addresses, a warning before every payment and for new recipients, stealth payments
        and the light client{PHONE ? "" : ", with Mittens on a local model"}. Each option can also be set on its own below.
      </p>
      {/* Phone: the switch already says on / off. */}
      {!PHONE && (
        <div className={styles.privacySummary}>
          <span className={styles.privacyBadge} aria-label={maximumPrivacy ? "Max privacy is on" : "Max privacy is off"}>
            <Icon name="lock" size={16} strokeWidth={2} />
            {maximumPrivacy ? "Max privacy on" : "Max privacy off"}
          </span>
        </div>
      )}
      <SwitchRow
        label="Maximum privacy"
        help="Show full addresses, warn for new recipients, and warn above every payment."
        checked={maximumPrivacy}
        onChange={(on) => void setMaximumPrivacy(on)}
        disabled={busy}
        privacy
      />

      <h2 className={styles.rowLabel}>Options</h2>
      {PHONE ? <UnavailablePrivacyRow label="Local models" help="Not available on the phone yet." /> : <LocalModels />}
      <SwitchRow
        label="Stealth payments"
        help="Batch payments to saved contacts go to a fresh one-time address, so they can't be linked to the contact's main address. The contact must have registered one."
        checked={view.stealthPayments}
        onChange={(on) => void setPreference("stealth_payments", on)}
        disabled={busy}
        privacy
      />
      <button type="button" className={styles.secondary} onClick={onOpenStealth}>
        Manage stealth addresses
      </button>
      <SwitchRow
        label="Light client"
        help={PHONE ? "Double-checks the network’s answers." : "Merkle proofs verify account state and chain data locally."}
        checked={view.lightClient}
        onChange={(on) => void setPreference("light_client", on)}
        disabled={busy}
        privacy
      />
      {/* Maximum privacy runs on local models only: the zkAPI row doesn't apply. */}
      {!NO_ZKAPI && !maximumPrivacy && <UnavailablePrivacyRow label="zkAPI" />}
    </>
  );
}

/** Desktop: the downloaded local models and the download dialog (it opens in Mittens beside the page). */
function LocalModels() {
  const openDownloads = useAssistantStore((s) => s.openDownloads);
  const downloaded = useAssistantStore((s) => s.downloaded);
  const models = useAssistantStore((s) => s.models);
  const progress = useAssistantStore((s) => s.progress);
  const refreshModels = useAssistantStore((s) => s.refreshModels);

  useEffect(() => {
    void refreshModels();
  }, [refreshModels]);

  const downloadingEntries = Object.entries(progress);

  return (
    <>
      <div className={styles.row}>
        <span className={styles.rowText}>
          <span className={styles.rowLabel}>Local models</span>
          <span className={styles.rowHelp}>
            {downloaded.length === 0
              ? "No models downloaded yet. Run Mittens fully on this computer."
              : `${downloaded.length} model${downloaded.length > 1 ? "s" : ""} downloaded (${downloaded.map((id) => models.find((m) => m.id === id)?.name ?? id).join(", ")}).`}
          </span>
          {downloadingEntries.length > 0 && (
            <span className={styles.rowHelp}>
              {downloadingEntries.map(([id, pct]) => `Downloading ${models.find((m) => m.id === id)?.name ?? id}: ${Math.round(pct)}%`).join(" · ")}
            </span>
          )}
        </span>
        <button type="button" className={styles.primarySmall} onClick={() => openDownloads()}>
          {downloaded.length === 0 ? "Download a model" : "Manage models"}
        </button>
      </div>
      <Fold summary="What changes in local mode">
        <div className={styles.plainBlock}>
          <span className={styles.rowHelp}>
            Local mode runs on-device: prompt-injection and transaction signing checks are preserved, while cloud privacy routing (Tor, OHTTP, and masking) is skipped.
          </span>
        </div>
      </Fold>
    </>
  );
}

function UnavailablePrivacyRow({ label, help = "Not available in this build." }: { label: string; help?: string }) {
  return (
    <div className={[styles.row, styles.privacyRow].join(" ")}>
      <span className={styles.rowText}>
        <span className={styles.rowLabel}>{label}</span>
        <span className={styles.rowHelp}>{help}</span>
      </span>
      <button type="button" role="switch" aria-checked={false} aria-label={`${label} unavailable`} className={styles.switch} disabled>
        <span />
      </button>
    </div>
  );
}
