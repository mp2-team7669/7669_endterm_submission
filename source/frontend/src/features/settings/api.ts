/**
 * The saved settings the agent reads, in the encrypted local database, through the Rust commands in
 * src-tauri/src/commands/storage.rs (`preferences`) and commands/safety_preferences.rs
 * (`safety_preferences`). The only file in this feature that calls native(). Every call needs local
 * data to be unlocked. Rust checks every value again.
 */
import { isTauri } from "@tauri-apps/api/core";
import { native } from "@/lib/backend";
import { parseEthWei, SEPOLIA } from "@/features/schedules/input";

/** The browser preview has no local database. */
export const hasLocalData = () => isTauri();

/** display_currency, default_network, default_account (absent keys are left out). */
export type SavedPreferences = Partial<Record<"display_currency" | "default_network" | "default_account", string>>;

export const getPreferences = () => native<SavedPreferences>("preferences_get");
export const setCurrency = (code: string) => native<void>("preferences_set", { key: "display_currency", value: code });
/** The agent's default account: CAIP-10 on Sepolia, the only chain drafts run on. */
export const setDefaultAccount = (address: string) => native<void>("preferences_set", { key: "default_account", value: `${SEPOLIA}:${address}` });

/** The address part of a saved default account, or null. */
export function defaultAccountAddress(saved: SavedPreferences): string | null {
  const m = /^eip155:\d+:(0x[0-9a-fA-F]{40})$/.exec(saved.default_account ?? "");
  return m ? m[1]! : null;
}

export interface SafetySettings {
  alwaysFullAddress: boolean;
  warnNewRecipient: boolean;
  /** "0.005"; null when no limit is saved. */
  warnAboveEth: string | null;
}

interface SafetyRow {
  key: string;
  valueJson: string;
}

/** "5000000000000000" → "0.005". */
export function weiToEth(wei: string): string {
  const padded = wei.padStart(19, "0");
  const frac = padded.slice(-18).replace(/0+$/, "");
  return `${BigInt(padded.slice(0, -18))}${frac ? `.${frac}` : ""}`;
}

/** Saved rows → settings. Rows that don't parse are ignored, as the agent does (appSafety.ts readSafetySettings). */
export function parseSafety(rows: readonly SafetyRow[]): SafetySettings {
  const out: SafetySettings = { alwaysFullAddress: false, warnNewRecipient: false, warnAboveEth: null };
  for (const row of rows) {
    let v: unknown;
    try {
      v = JSON.parse(row.valueJson);
    } catch {
      continue;
    }
    if (row.key === "always_full_address" && typeof v === "boolean") out.alwaysFullAddress = v;
    else if (row.key === "warn_new_recipient" && typeof v === "boolean") out.warnNewRecipient = v;
    else if (row.key === "warn_above_wei" && typeof v === "string" && /^(?:0|[1-9]\d{0,37})$/.test(v)) out.warnAboveEth = weiToEth(v);
  }
  return out;
}

export const getSafety = async () => parseSafety(await native<SafetyRow[]>("safety_prefs_get"));

/** From this screen the user may loosen as well as tighten: source "settings", never "chat". */
const setSafety = (key: string, valueJson: string) => native<unknown>("safety_prefs_set", { key, valueJson, source: "settings" });

export const setSafetySwitch = (key: "always_full_address" | "warn_new_recipient", on: boolean) => setSafety(key, JSON.stringify(on));

/** Saves the warning limit. False (nothing saved) unless a positive ETH amount with at most 18 decimals. */
export async function setWarnAbove(ethText: string): Promise<boolean> {
  const wei = parseEthWei(ethText);
  if (wei === null) return false;
  await setSafety("warn_above_wei", JSON.stringify(wei.toString()));
  return true;
}

/** "Only pay people in my address book" (SG-11): Rust refuses any other recipient while it is on. Off when nothing is saved. */
export const getOnlyContacts = async () =>
  (await native<SafetyRow[]>("safety_prefs_get")).some((row) => row.key === "only_contacts" && row.valueJson === "true");
export const onlyContactsOn = () => setSafety("only_contacts", "true");
/** Turning it off needs the device password; Rust checks it. */
export const onlyContactsOff = (password: string) => native<unknown>("safety_only_contacts_off", { password });

/**
 * A safety warning made less strict from a chat card (SG-10). The agent proposes it; only this screen's code
 * labels it, and only the user's Confirm saves it, as "settings". The agent's own platform saves "chat" only,
 * which Rust lets tighten, never loosen.
 */
export type SafetyLoosen =
  | { key: "warn_new_recipient" | "always_full_address"; valueJson: "false"; wasJson: "true" }
  | { key: "warn_above_wei"; valueJson: string; wasJson: string };

const WEI = /^"(?:0|[1-9]\d{0,37})"$/;

/** The agent's option as a loosening, or null if it is anything else. */
export function safetyLoosen(o: unknown): SafetyLoosen | null {
  if (typeof o !== "object" || o === null) return null;
  const key = "key" in o ? o.key : undefined;
  const valueJson = "valueJson" in o ? o.valueJson : undefined;
  const wasJson = "wasJson" in o ? o.wasJson : undefined;
  if ((key === "warn_new_recipient" || key === "always_full_address") && valueJson === "false" && wasJson === "true") return { key, valueJson, wasJson };
  if (key === "warn_above_wei" && typeof valueJson === "string" && typeof wasJson === "string" && WEI.test(valueJson) && WEI.test(wasJson)) {
    return BigInt(JSON.parse(valueJson)) > BigInt(JSON.parse(wasJson)) ? { key, valueJson, wasJson } : null;
  }
  return null;
}

/** The card's text, from the values themselves. */
export function safetyLoosenLabel(c: SafetyLoosen): string {
  if (c.key === "warn_new_recipient") return "Warn on new recipients: on → off";
  if (c.key === "always_full_address") return "Always show full addresses: on → off";
  return `Warn on sends above: ${weiToEth(JSON.parse(c.wasJson))} → ${weiToEth(JSON.parse(c.valueJson))} ETH`;
}

/** Saves the loosening if the setting still has the value the card showed. A fixed line either way. */
export async function applySafetyLoosen(c: SafetyLoosen): Promise<{ ok: boolean; line: string }> {
  const row = (await native<SafetyRow[]>("safety_prefs_get")).find((r) => r.key === c.key);
  if ((row ? row.valueJson : null) !== c.wasJson) {
    return { ok: false, line: "Your safety settings changed since this card was shown, so nothing changed. Ask again if you still want it." };
  }
  await setSafety(c.key, c.valueJson);
  if (c.key === "warn_above_wei") return { ok: true, line: `Saved: I'll warn you on sends above ${weiToEth(JSON.parse(c.valueJson))} ETH.` };
  return { ok: true, line: c.key === "warn_new_recipient" ? "Saved: I won't warn you about new recipients." : "Saved: addresses are shortened again." };
}
