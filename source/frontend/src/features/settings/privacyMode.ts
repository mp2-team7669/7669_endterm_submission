import { isTauri } from "@tauri-apps/api/core";
import { playMaxPrivacy, stopMaxPrivacy } from "@/features/animations";
import { native, setLightClientEnabled } from "@/lib/backend";
import { useLayoutStore } from "@/store/layoutStore";

export interface SafetyPreference {
  key: string;
  valueJson: string;
  source: string;
  updatedAt: number | null;
}

export interface PrivacySafetyView {
  fullAddress: boolean;
  warnNewRecipient: boolean;
  warnAboveWei: bigint | null;
  lightClient: boolean;
  /** Batch payments to saved contacts go to fresh stealth addresses (ERC-5564); a contact with no registered stealth address is refused. Maximum privacy turns it on, but it is not part of the Maximum privacy test, so the user can still turn it off. */
  stealthPayments: boolean;
}

export const OFF_THRESHOLD_WEI = 100n * (10n ** 18n);

export function parsePrivacySafetyRows(rows: SafetyPreference[]): PrivacySafetyView {
  let fullAddress = false;
  let warnNewRecipient = false;
  let warnAboveWei: bigint | null = null;
  let lightClient = true;
  let stealthPayments = false;
  for (const row of rows) {
    let value: unknown;
    try {
      value = JSON.parse(row.valueJson);
    } catch {
      continue;
    }
    if (row.key === "always_full_address" && typeof value === "boolean") fullAddress = value;
    if (row.key === "warn_new_recipient" && typeof value === "boolean") warnNewRecipient = value;
    if (row.key === "light_client" && typeof value === "boolean") lightClient = value;
    if (row.key === "stealth_payments" && typeof value === "boolean") stealthPayments = value;
    if (row.key === "warn_above_wei" && typeof value === "string" && /^(?:0|[1-9]\d{0,37})$/u.test(value)) {
      warnAboveWei = BigInt(value);
    }
  }
  return { fullAddress, warnNewRecipient, warnAboveWei, lightClient, stealthPayments };
}

export function isMaximumPrivacy(view: PrivacySafetyView): boolean {
  return view.fullAddress && view.warnNewRecipient && view.warnAboveWei === 0n && view.lightClient;
}

let previousPrivacySnapshot: PrivacySafetyView | null = null;

export function capturePreviousPrivacy(view: PrivacySafetyView): void {
  if (previousPrivacySnapshot === null) {
    previousPrivacySnapshot = { ...view };
  }
}

export function clearPreviousPrivacy(): void {
  previousPrivacySnapshot = null;
}

export async function applyMaximumPrivacyPreferences(
  on: boolean,
  currentView?: PrivacySafetyView,
): Promise<PrivacySafetyView> {
  if (on) {
    if (currentView) capturePreviousPrivacy(currentView);
    await native<SafetyPreference>("safety_prefs_set", { key: "always_full_address", valueJson: "true", source: "settings" });
    await native<SafetyPreference>("safety_prefs_set", { key: "warn_new_recipient", valueJson: "true", source: "settings" });
    await native<SafetyPreference>("safety_prefs_set", { key: "warn_above_wei", valueJson: JSON.stringify("0"), source: "settings" });
    await native<SafetyPreference>("safety_prefs_set", { key: "light_client", valueJson: "true", source: "settings" });
    await native<SafetyPreference>("safety_prefs_set", { key: "stealth_payments", valueJson: "true", source: "settings" });
  } else {
    const previous = previousPrivacySnapshot;
    await native<SafetyPreference>("safety_prefs_set", {
      key: "always_full_address",
      valueJson: JSON.stringify(previous?.fullAddress ?? false),
      source: "settings",
    });
    await native<SafetyPreference>("safety_prefs_set", {
      key: "warn_new_recipient",
      valueJson: JSON.stringify(previous?.warnNewRecipient ?? false),
      source: "settings",
    });
    await native<SafetyPreference>("safety_prefs_set", {
      key: "warn_above_wei",
      valueJson: JSON.stringify((previous?.warnAboveWei ?? OFF_THRESHOLD_WEI).toString()),
      source: "settings",
    });
    await native<SafetyPreference>("safety_prefs_set", {
      key: "light_client",
      valueJson: JSON.stringify(previous?.lightClient ?? true),
      source: "settings",
    });
    await native<SafetyPreference>("safety_prefs_set", {
      key: "stealth_payments",
      valueJson: JSON.stringify(previous?.stealthPayments ?? false),
      source: "settings",
    });
  }

  const nextRows = await native<SafetyPreference[]>("safety_prefs_get");
  const next = parsePrivacySafetyRows(nextRows);
  await setLightClientEnabled(next.lightClient);
  useLayoutStore.getState().setMaxPrivacy(isMaximumPrivacy(next));
  if (on) {
    playMaxPrivacy();
  } else {
    stopMaxPrivacy();
    clearPreviousPrivacy();
  }
  return next;
}

let launchResetPromise: Promise<void> | null = null;

/** Resets persisted Maximum privacy preferences to off once per app launch so the app always starts with Max privacy off. */
export function ensureMaxPrivacyOffOnLaunch(): Promise<void> {
  if (!isTauri()) return Promise.resolve();
  if (!launchResetPromise) {
    launchResetPromise = (async () => {
      try {
        const rows = await native<SafetyPreference[]>("safety_prefs_get");
        if (isMaximumPrivacy(parsePrivacySafetyRows(rows))) {
          await native<SafetyPreference>("safety_prefs_set", { key: "always_full_address", valueJson: "false", source: "settings" });
          await native<SafetyPreference>("safety_prefs_set", { key: "warn_new_recipient", valueJson: "false", source: "settings" });
          await native<SafetyPreference>("safety_prefs_set", {
            key: "warn_above_wei",
            valueJson: JSON.stringify(OFF_THRESHOLD_WEI.toString()),
            source: "settings",
          });
        }
      } catch {
        // Clear so opening the page later can retry if storage was not ready yet.
        launchResetPromise = null;
      }
    })();
  }
  return launchResetPromise;
}
