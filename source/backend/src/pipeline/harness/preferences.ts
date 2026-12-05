/**
 * The user's saved settings, and what they change in a turn.
 *
 * The model is told only a fact the code made true on this turn, never a stored value. Today that
 * is one fact: no account was selected, so the saved default account is in use. The display
 * currency is saved but not used yet (there are no exchange rates; user decision 2026-11-24), and
 * default-network suggestions are paused because only Sepolia can send (prefs/analyze.ts). Each
 * comes back here when the code acts on it.
 *
 * PLACEHOLDER(preferences-source): NullPreferences unless a source is passed (the terminal passes
 * PreferenceProvider over the encrypted `preferences` table).
 */
import { SEPOLIA } from "../../chain/config";
import type { WalletSummary } from "../../platform/types";
import { HarnessContext } from "../../schemas/harness";

/** The currencies the Settings screen offers (frontend SettingsPanel.tsx). */
export const DISPLAY_CURRENCIES: readonly string[] = ["USD", "INR", "EUR"];

/** Saved settings as the `preferences` table holds them. Values are untrusted until checked here. */
export interface SavedPreferences {
  display_currency?: unknown;
  /** CAIP-2, e.g. "eip155:11155111". */
  default_network?: unknown;
  /** Only whether it is set reaches the prompt. */
  default_account?: unknown;
}

export interface PreferenceSource {
  get(): Promise<SavedPreferences>;
}

export class NullPreferences implements PreferenceSource {
  async get(): Promise<SavedPreferences> {
    return {};
  }
}

const CAIP10 = /^(eip155:[1-9][0-9]*):(0x[0-9a-fA-F]{40})$/;

/**
 * The turn's account when none is selected: the saved default, if it is a Sepolia account (the
 * only chain drafts run on) that exactly one wallet holds. Otherwise null, and the pipeline asks.
 */
export async function defaultAccountContext(saved: SavedPreferences, wallets: () => Promise<WalletSummary[]>): Promise<HarnessContext | null> {
  const m = typeof saved.default_account === "string" ? CAIP10.exec(saved.default_account) : null;
  if (!m || m[1] !== SEPOLIA) return null;
  const address = m[2]!.toLowerCase();
  const holders = (await wallets()).flatMap((w) => w.accounts.filter((a) => a.chainId === SEPOLIA && a.address.toLowerCase() === address).map((a) => ({ w, a })));
  if (holders.length !== 1) return null;
  const parsed = HarnessContext.safeParse({ wallet: holders[0]!.w.name, from: holders[0]!.a.address });
  return parsed.success ? parsed.data : null;
}

/** The system-prompt line for this turn's settings facts, or null. Fixed text: no stored value is ever copied in. */
export function preferencesText(facts: { defaultAccountInUse?: boolean } | undefined): string | null {
  return facts?.defaultAccountInUse ? "No account was selected, so the wallet is using the user's saved default account for this request." : null;
}
