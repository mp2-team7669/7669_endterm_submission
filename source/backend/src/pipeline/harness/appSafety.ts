/**
 * Stricter-only safety settings from chat (docs/tasks/app-wiring-and-memory.md §6, Phase 4; user
 * decisions 2026-11-24). Applied by the background preference job (prefs/background.ts) after its
 * whole-message checks (appGate.ts), like contacts from chat; turn.ts only gains the optional
 * `safetyWarnings` hook.
 *
 *   applySafetyStatements() "warn me above 0.005 ETH", "always show the full address", "warn me when
 *                           I send to someone new" → saved at once (stricter can't hurt), with a fixed
 *                           line. Loosening ("skip the review", "stop warning me", raising a limit,
 *                           turning a setting off) → a fixed refusal, nothing saved.
 *   readSafetySettings()    the saved settings, for the review card (always_full_address) and the
 *                           app's own lines. The pipeline's older lines stay short:
 *                           DECISION(full-address-everywhere).
 *   createSafetyWarnings()  the turn's `safetyWarnings` hook: soft warnings on sends and schedules.
 *
 * The values never reach a model: not in the prompt, not in the context, not in the summary. They
 * never change the transfer policy, the PIN, the review or any switch: nothing here can loosen
 * anything, and Rust refuses a looser value from chat as well.
 */
import { formatEther, parseEther } from "viem";
import { recipientOrigin } from "../../contacts/fromChat";
import type { Platform, SafetyKey } from "../../platform/types";
import type { Issue } from "../../schemas/harness";
import type { SafetyStatement } from "../prefs/safety";
import type { SafetyWarningInput } from "./turn";

export interface SafetySettings {
  alwaysFullAddress: boolean;
  warnNewRecipient: boolean;
  /** Null: no limit set. */
  warnAboveWei: bigint | null;
}

export const NO_SAFETY_SETTINGS: SafetySettings = { alwaysFullAddress: false, warnNewRecipient: false, warnAboveWei: null };

/** ETH for display: "0.005", never exponent notation. */
export const ethText = (wei: bigint): string => formatEther(wei);

export const safetyLines = {
  savedFullAddress: "Saved: I'll always show full addresses before you send.",
  savedNewRecipient: "Saved: I'll warn you when you send to someone new.",
  savedLimit: (eth: string) => `Saved: I'll warn you on sends above ${eth} ETH.`,
  lowered: (eth: string, was: string) => `Saved: I'll warn you on sends above ${eth} ETH (was ${was} ETH).`,
  aboveCap: (cap: string) => `Sends above ${cap} ETH are blocked anyway.`,
  unit: "I can set the warning in ETH, e.g. 'warn me above 0.005 ETH'.",
  protection: "I can't turn off the PIN or the review. They protect every transaction. I can add extra warnings if you'd like.",
  /** Loosening is only for a Settings screen, which doesn't exist yet: PLACEHOLDER(safety-settings-ui). */
  looser: "You can't raise or turn off a warning from chat. You can add new warnings or lower a limit.",
  failed: "I couldn't save that setting right now, so nothing changed.",
};

/** Soft warnings: shown word for word on the reply and the review card, never sent to the LLM. */
export const safetyWarningText = {
  above: (eth: string) => `This is more than the ${eth} ETH you asked to be warned about.`,
  noPrice: (eth: string) => `I couldn't check this against your ${eth} ETH warning limit (no live price).`,
  newRecipient: "You asked to be warned about new recipients: this address isn't in your address book.",
  newFromChat: (name: string) => `You asked to be warned about new recipients: ${name} was added from chat and isn't confirmed.`,
};

// ---- reading -----------------------------------------------------------------------------------------

/** The saved settings. Rows that don't parse are ignored (only a stricter value can replace them). Throws if they can't be read. */
export async function readSafetySettings(platform: Platform): Promise<SafetySettings> {
  const store = platform.safetyPreferences;
  if (!store) return NO_SAFETY_SETTINGS;
  const out: SafetySettings = { ...NO_SAFETY_SETTINGS };
  for (const row of await store.get()) {
    let v: unknown;
    try {
      v = JSON.parse(row.valueJson);
    } catch {
      continue;
    }
    if (row.key === "always_full_address" && typeof v === "boolean") out.alwaysFullAddress = v;
    else if (row.key === "warn_new_recipient" && typeof v === "boolean") out.warnNewRecipient = v;
    else if (row.key === "warn_above_wei" && typeof v === "string" && /^(?:0|[1-9]\d{0,37})$/u.test(v)) out.warnAboveWei = BigInt(v);
  }
  return out;
}

/** The settings, or the defaults when they can't be read (locked storage): for display only, never for warnings. */
export async function displaySettings(platform: Platform): Promise<SafetySettings> {
  try {
    return await readSafetySettings(platform);
  } catch {
    return NO_SAFETY_SETTINGS;
  }
}

// ---- applying what the user said ----------------------------------------------------------------------

/** Applies the statements in order and returns their lines (each line once). Never throws. */
export async function applySafetyStatements(platform: Platform, statements: readonly SafetyStatement[], capEth: string): Promise<string[]> {
  const lines: string[] = [];
  const say = (l: string) => {
    if (!lines.includes(l)) lines.push(l);
  };
  const store = platform.safetyPreferences;
  let current: SafetySettings | null = null;
  const load = async (): Promise<SafetySettings | null> => {
    if (current) return current;
    try {
      current = await readSafetySettings(platform);
    } catch {
      current = null;
    }
    return current;
  };
  const save = async (key: SafetyKey, valueJson: string): Promise<boolean> => {
    if (!store) return false;
    try {
      await store.set(key, valueJson, "chat");
      return true;
    } catch {
      return false;
    }
  };

  for (const s of statements) {
    if (s.kind === "loosen") {
      say(s.what === "protection" ? safetyLines.protection : safetyLines.looser);
      continue;
    }
    if (s.kind === "threshold_unit") {
      say(safetyLines.unit);
      continue;
    }
    // A save needs the saved values first (to refuse a raise); unreadable → nothing is saved.
    const cur = store ? await load() : null;
    if (!cur) {
      say(safetyLines.failed);
      continue;
    }
    if (s.kind === "set_bool") {
      const field = s.key === "always_full_address" ? "alwaysFullAddress" : "warnNewRecipient";
      if (!cur[field] && !(await save(s.key, "true"))) {
        say(safetyLines.failed);
        continue;
      }
      cur[field] = true;
      say(s.key === "always_full_address" ? safetyLines.savedFullAddress : safetyLines.savedNewRecipient);
      continue;
    }
    // set_threshold: raising a saved limit is loosening
    const was = cur.warnAboveWei;
    if (was !== null && s.wei > was) {
      say(safetyLines.looser);
      continue;
    }
    if (was !== s.wei && !(await save("warn_above_wei", JSON.stringify(s.wei.toString())))) {
      say(safetyLines.failed);
      continue;
    }
    cur.warnAboveWei = s.wei;
    const head = was !== null && was !== s.wei ? safetyLines.lowered(ethText(s.wei), ethText(was)) : safetyLines.savedLimit(ethText(s.wei));
    let cap: bigint | null = null;
    try {
      cap = parseEther(capEth);
    } catch {
      cap = null;
    }
    say(cap !== null && s.wei > cap ? `${head} ${safetyLines.aboveCap(capEth)}` : head);
  }
  return lines;
}

// ---- the turn's safetyWarnings hook --------------------------------------------------------------------

/** Sends and scheduled payments; swaps are not sends (§6.1). */
const WARNED_INTENTS: ReadonlySet<string> = new Set(["send_crypto", "create_schedule"]);

/** USD price, or null when there's none or it is stale. */
function livePrice(prices: readonly { symbol: string; usd: string | number | null; stale?: boolean }[], symbol: string): number | null {
  const p = prices.find((x) => x.symbol.toUpperCase() === symbol.toUpperCase());
  if (!p || p.usd === null || p.stale) return null;
  const n = Number(p.usd);
  return Number.isFinite(n) && n > 0 ? n : null;
}

async function aboveLimit(platform: Platform, amount: NonNullable<SafetyWarningInput["amount"]>, limit: bigint): Promise<Issue | null> {
  const eth = ethText(limit);
  if (amount.token.toUpperCase() === "ETH") {
    let wei: bigint;
    try {
      wei = parseEther(amount.value);
    } catch {
      return { code: "safety.limit_unchecked", message: safetyWarningText.noPrice(eth) };
    }
    return wei > limit ? { code: "safety.above_limit", message: safetyWarningText.above(eth) } : null;
  }
  let prices: { symbol: string; usd: string | number | null; stale?: boolean }[] = [];
  try {
    prices = (await platform.prices.get()).prices;
  } catch {
    prices = [];
  }
  const ethUsd = livePrice(prices, "ETH");
  const tokenUsd = livePrice(prices, amount.token);
  const value = Number(amount.value);
  if (ethUsd === null || tokenUsd === null || !Number.isFinite(value)) return { code: "safety.limit_unchecked", message: safetyWarningText.noPrice(eth) };
  return value * tokenUsd > Number(eth) * ethUsd ? { code: "safety.above_limit", message: safetyWarningText.above(eth) } : null;
}

/**
 * The turn's `safetyWarnings` hook. Throws when the settings can't be read, so the turn says it
 * couldn't check them (never silent).
 */
export function createSafetyWarnings(platform: Platform): (input: SafetyWarningInput) => Promise<Issue[]> {
  return async (input) => {
    if (!WARNED_INTENTS.has(input.intent)) return [];
    const settings = await readSafetySettings(platform);
    const out: Issue[] = [];
    if (settings.warnAboveWei !== null && input.amount) {
      const issue = await aboveLimit(platform, input.amount, settings.warnAboveWei);
      if (issue) out.push(issue);
    }
    const to = input.recipient;
    if (settings.warnNewRecipient && to) {
      const own = input.ownAddresses.includes(to.address.toLowerCase()) || to.address.toLowerCase() === input.ctx?.from?.toLowerCase();
      if (!own) {
        // No send history is available (PLACEHOLDER(recipient-history)): anyone who isn't a confirmed
        // contact or your own account counts as new, which is stricter than "never sent to".
        if (to.label !== "saved contact") out.push({ code: "safety.new_recipient", message: safetyWarningText.newRecipient });
        else {
          // A contact added from chat and not confirmed is still someone new.
          const origin = await recipientOrigin(to.address, platform.contacts, platform.contactOrigins);
          if (origin) out.push({ code: "safety.new_recipient", message: safetyWarningText.newFromChat(origin.name) });
        }
      }
    }
    return out;
  };
}
