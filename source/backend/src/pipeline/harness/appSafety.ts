/**
 * Stricter-only safety settings from chat (docs/tasks/app-wiring-and-memory.md §6, Phase 4; user
 * decisions 2026-11-24). Applied by the app agent (app.ts) after its whole-message checks (appGate.ts);
 * the turn reads them through createSafetyWarnings.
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
import { CHAINS } from "../../chain/config";
import { recipientOrigin } from "../../contacts/fromChat";
import type { Platform, SafetyKey, WalletSummary } from "../../platform/types";
import type { HarnessContext, Issue } from "../../schemas/harness";
import type { Leaf } from "../../schemas/intent";
import type { ResolvedAmount, ResolvedRecipient } from "./prechecks/types";
import type { SafetyStatement } from "../prefs/safety";
import { defaultAccountContext, DISPLAY_CURRENCIES, type SavedPreferences } from "./preferences";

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
  /** A loosening waits for its confirm card (v2 app). */
  confirmCard: "That makes a warning less strict, so I need your OK: confirm it on the card.",
  pickCard: "Which warning? Pick it on the card. To raise the send limit, say e.g. 'warn me above 0.05 ETH'.",
  allOff: "Your on/off warnings are already off. To raise the send limit, say e.g. 'warn me above 0.05 ETH'.",
  limitOff: "The send warning can't be switched off, only raised, e.g. 'warn me above 0.05 ETH'.",
  alreadyOff: "That warning is already off.",
  changedMeanwhile: "Your safety settings changed since this card was shown, so nothing changed. Ask again if you still want it.",
  expired: "This card has expired, so nothing changed. Ask again if you still want it.",
  savedOff: (what: string) => `Saved: ${what}.`,
  readFailed: "I couldn't read your settings right now.",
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

/**
 * The reply to "what are my settings?": fixed lines built from the saved values, never sent to a model.
 * Unreadable storage (locked) → one failure line, never defaults shown as if they were saved.
 */
export async function settingsText(platform: Platform, wallets: () => Promise<WalletSummary[]>, capEth: string): Promise<string> {
  let safety: SafetySettings;
  let saved: SavedPreferences;
  try {
    safety = await readSafetySettings(platform);
    saved = (await platform.preferences?.get()) ?? {};
  } catch {
    return safetyLines.readFailed;
  }
  const currency = typeof saved.display_currency === "string" && DISPLAY_CURRENCIES.includes(saved.display_currency) ? saved.display_currency : "not set";
  const network = typeof saved.default_network === "string" && Object.hasOwn(CHAINS, saved.default_network) ? CHAINS[saved.default_network]!.name : "not set";
  const account = await defaultAccountContext(saved, wallets).catch(() => null);
  const onOff = (on: boolean) => (on ? "on" : "off");
  return [
    "Your settings:",
    `• Currency: ${currency}`,
    `• Default network: ${network}`,
    `• Default account: ${account ? `${account.from} (${account.wallet})` : "not set"}`,
    `• Warn on sends above: ${safety.warnAboveWei === null ? "off" : `${ethText(safety.warnAboveWei)} ETH`}`,
    `• Warn on new recipients: ${onOff(safety.warnNewRecipient)}`,
    `• Always show full addresses: ${onOff(safety.alwaysFullAddress)}`,
    `• Spending limit: sends above ${capEth} ETH are blocked`,
    "You can add stricter warnings here.",
  ].join("\n");
}

// ---- loosening, after the user's tap on a confirm card -----------------------------------------------------

/** A loosening waiting for its confirm card: `valueJson` replaces `wasJson`. `label` is the card's fixed text. */
export interface SafetyChange {
  key: SafetyKey;
  valueJson: string;
  wasJson: string;
  label: string;
}

const OFF_LABEL = { warn_new_recipient: "Warn on new recipients: on → off", always_full_address: "Always show full addresses: on → off" } as const;
const OFF_SAVED = { warn_new_recipient: "I won't warn you about new recipients", always_full_address: "addresses are shortened again" } as const;

/**
 * The user confirmed a card: saved only if the setting still has the value the card showed (a change in
 * Settings or another card meanwhile → nothing saved). Saved as "settings", the only source Rust lets
 * loosen. Never throws.
 */
export async function confirmSafetyChange(platform: Platform, c: SafetyChange): Promise<{ ok: boolean; line: string }> {
  const store = platform.safetyPreferences;
  if (!store) return { ok: false, line: safetyLines.failed };
  try {
    const row = (await store.get()).find((r) => r.key === c.key);
    if ((row ? row.valueJson : null) !== c.wasJson) return { ok: false, line: safetyLines.changedMeanwhile };
    await store.set(c.key, c.valueJson, "settings");
  } catch {
    return { ok: false, line: safetyLines.failed };
  }
  if (c.key === "warn_above_wei") return { ok: true, line: safetyLines.savedLimit(ethText(BigInt(JSON.parse(c.valueJson) as string))) };
  return { ok: true, line: safetyLines.savedOff(OFF_SAVED[c.key as keyof typeof OFF_SAVED]) };
}

// ---- applying what the user said ----------------------------------------------------------------------

/**
 * Applies the statements in order and returns their lines (each line once). Never throws.
 * With `cards` (the v2 app, which shows confirm cards), a loosening becomes a card instead of a refusal,
 * and nothing is saved for it: one option when it names its warning, every warning that is on when it
 * doesn't ("stop warning me"). Without `cards` every loosening is refused.
 */
export async function applySafetyStatements(platform: Platform, statements: readonly SafetyStatement[], capEth: string, cards?: SafetyChange[][]): Promise<string[]> {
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
    if (s.kind === "loosen" && (s.what === "protection" || !cards)) {
      say(s.what === "protection" ? safetyLines.protection : safetyLines.looser);
      continue;
    }
    if (s.kind === "loosen" && s.target === "warn_above_wei") {
      say(safetyLines.limitOff);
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
    if (s.kind === "loosen") {
      // Only an on/off warning gets here, and only with `cards` (handled above otherwise).
      const keys = s.target ? [s.target as keyof typeof OFF_LABEL] : (Object.keys(OFF_LABEL) as (keyof typeof OFF_LABEL)[]);
      const on = keys.filter((k) => cur[k === "always_full_address" ? "alwaysFullAddress" : "warnNewRecipient"]);
      if (!on.length) {
        say(s.target ? safetyLines.alreadyOff : safetyLines.allOff);
        continue;
      }
      const options = on.filter((k) => !cards?.flat().some((c) => c.key === k)).map((key) => ({ key, valueJson: "false", wasJson: "true", label: OFF_LABEL[key] }));
      if (options.length) cards?.push(options);
      say(on.length > 1 ? safetyLines.pickCard : safetyLines.confirmCard);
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
      if (cards) {
        const valueJson = JSON.stringify(s.wei.toString());
        if (!cards.flat().some((c) => c.key === "warn_above_wei")) cards.push([{ key: "warn_above_wei", valueJson, wasJson: JSON.stringify(was.toString()), label: `Warn on sends above: ${ethText(was)} → ${ethText(s.wei)} ETH` }]);
        say(safetyLines.confirmCard);
      } else say(safetyLines.looser);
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

/** What the safety-warnings hook sees: values code already resolved, never the user's text. */
export interface SafetyWarningInput {
  intent: Leaf;
  ctx?: HarnessContext;
  recipient: ResolvedRecipient | null;
  amount: ResolvedAmount | null;
  /** Lower-case addresses of the user's accounts (from the prechecks). */
  ownAddresses: readonly string[];
}
