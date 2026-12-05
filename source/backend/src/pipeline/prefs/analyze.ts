/**
 * One user message -> pending preference suggestions for the v1 kinds (display currency, default
 * network, default account). A port of analyze_v1() in training/src/training/reference/pref_extract.py:
 * the classifier on each sentence (and on the clauses of a sentence it does not accept), then the
 * whole message as a fallback; the value always comes from the rule extractors.
 *
 * Nothing here saves anything. appValue() applies the app's limits (closed lists only), and
 * resolveAccount() turns an account mention into one of the user's real accounts, or nothing.
 */
import { DEFAULT_CHAIN_ID } from "../../chain/config";
import type { WalletSummary } from "../../platform/types";
import { DISPLAY_CURRENCIES } from "../harness/preferences";
import { isContactLabel, type PrefLabel, type PrefModel } from "./classify";
import { extractAccount, extractCurrency, extractNetwork, sentences, splitClauses, type AccountValue, type CurrencyValue, type NetworkValue } from "./extract";

export const V1_KINDS = ["display_currency", "default_network", "default_account"] as const;
export type V1Kind = (typeof V1_KINDS)[number];

const EXTRACT: Record<V1Kind, (text: string) => CurrencyValue | NetworkValue | AccountValue | null> = {
  display_currency: extractCurrency,
  default_network: extractNetwork,
  default_account: extractAccount,
};

export interface PrefSuggestion {
  kind: V1Kind;
  /** From the extractors; null when the kind was recognised but no value was found. */
  value: CurrencyValue | NetworkValue | AccountValue | null;
  /** The sentence or clause it came from. Kept in memory only, never stored. */
  source_text: string;
  status: "pending_confirmation" | "needs_clarification";
  /** The whole message's prediction. */
  prediction: { label: PrefLabel; margin: number; accepted: boolean };
}

const isV1 = (k: string): k is V1Kind => (V1_KINDS as readonly string[]).includes(k);

/** json.dumps(sort_keys=True) equality, for de-duplication. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
}

/** Suggestions for one message. Empty for a message the classifier does not take (empty, over 500 characters). */
export function analyzePreferences(model: PrefModel, text: string): PrefSuggestion[] {
  const pred = model.classify(text);
  if (!pred) return [];
  const meta = { label: pred.label, margin: pred.margin, accepted: pred.accepted };
  const out: Omit<PrefSuggestion, "prediction">[] = [];
  const seen = new Set<string>();
  const accepted = (unit: string) => {
    const p = model.classify(unit);
    return p && p.accepted && !isContactLabel(p.label) && p.label !== "none" ? p.label : null;
  };
  const add = (kind: PrefLabel, unit: string) => {
    if (!isV1(kind)) return;
    const value = EXTRACT[kind](unit);
    const key = `${kind}|${canonical(value)}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ kind, value, source_text: unit, status: value ? "pending_confirmation" : "needs_clarification" });
  };
  for (const sent of sentences(text)) {
    const label = accepted(sent);
    if (label) {
      add(label, sent);
      continue;
    }
    const parts = splitClauses(sent);
    if (parts.length > 1 && !model.classify(sent)?.accepted) {
      for (const part of parts) {
        const l = accepted(part);
        if (l) add(l, part);
      }
    }
  }
  if (pred.accepted && !isContactLabel(pred.label) && pred.label !== "none" && !out.some((x) => x.kind === pred.label)) add(pred.label, text);
  return out.map((x) => ({ ...x, prediction: meta }));
}

/** Chains the app can send on (the pipeline's drafts and the sidecar are Sepolia-only today). */
export const SENDABLE_CHAINS: readonly string[] = [DEFAULT_CHAIN_ID];

/** A value the app could save, after its limits. An account still needs resolveAccount(). */
export type AppValue =
  | { key: "display_currency"; value: string }
  | { key: "default_network"; value: string }
  | { key: "default_account"; candidate: AccountValue };

/**
 * Only closed-list values pass: a currency the Settings screen offers, a chain the app can send on
 * other than its default (none today, so network suggestions are paused), and an account mention meant for everything (the table holds one default, so
 * "for swaps" is not saved as the default for all).
 */
export function appValue(s: PrefSuggestion): AppValue | null {
  if (s.status !== "pending_confirmation" || !s.value) return null;
  if (s.kind === "display_currency") {
    const c = (s.value as CurrencyValue).currency;
    return DISPLAY_CURRENCIES.includes(c) ? { key: "display_currency", value: c } : null;
  }
  if (s.kind === "default_network") {
    // Paused (user decision 2026-11-24): only Sepolia can send, so a saved default network would
    // change nothing. A chain is suggested again once it is in SENDABLE_CHAINS besides the default.
    const id = `eip155:${(s.value as NetworkValue).chainId}`;
    return SENDABLE_CHAINS.includes(id) && id !== DEFAULT_CHAIN_ID ? { key: "default_network", value: id } : null;
  }
  const a = s.value as AccountValue;
  return a.scope === "all" ? { key: "default_account", candidate: a } : null;
}

const CAIP2 = /^eip155:[1-9][0-9]*$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const TRUNCATED = /^(0x[0-9a-fA-F]{1,40})(?:…|\.{2,3})([0-9a-fA-F]{1,40})$/;
/** A wallet name for comparison: lower case, single spaces, a last "wallet" / "account" word dropped ("savings wallet" = "Savings"). */
function nameKey(s: string): string {
  const w = s.toLowerCase().split(/\s+/).filter(Boolean);
  if (w.length > 1 && (w.at(-1) === "wallet" || w.at(-1) === "account")) w.pop();
  return w.join(" ");
}

/**
 * The one real account a mention points at, as CAIP-10 ("eip155:11155111:0x…"), or null when it
 * matches none or several. Never guesses: an ENS name is not resolved, an index needs exactly one
 * wallet, and a wallet name needs exactly one wallet of that name (see nameKey) with exactly one account.
 */
export function resolveAccount(c: AccountValue, wallets: readonly WalletSummary[]): string | null {
  const all = wallets.flatMap((w) => w.accounts.map((a) => ({ w, a })));
  let found: typeof all;
  const v = c.wallet;
  if (c.ref_type === "index") {
    const only = wallets.length === 1 ? wallets[0]!.accounts : [];
    const a = typeof v === "number" && v >= 1 ? only[v - 1] : undefined;
    found = a ? [{ w: wallets[0]!, a }] : [];
  } else if (typeof v !== "string" || c.ref_type === "ens") {
    found = [];
  } else if (c.ref_type === "address") {
    const t = TRUNCATED.exec(v);
    found = ADDRESS.test(v)
      ? all.filter(({ a }) => a.address.toLowerCase() === v.toLowerCase())
      : t
        ? all.filter(({ a }) => a.address.toLowerCase().startsWith(t[1]!.toLowerCase()) && a.address.toLowerCase().endsWith(t[2]!.toLowerCase()))
        : [];
  } else if (c.ref_type === "address_suffix") {
    found = all.filter(({ a }) => a.address.toLowerCase().endsWith(v.toLowerCase()));
  } else {
    const named = wallets.filter((w) => nameKey(w.name) === nameKey(v));
    found = named.length === 1 && named[0]!.accounts.length === 1 ? [{ w: named[0]!, a: named[0]!.accounts[0]! }] : [];
  }
  if (found.length !== 1) return null;
  const { a } = found[0]!;
  return CAIP2.test(a.chainId) && ADDRESS.test(a.address) ? `${a.chainId}:${a.address}` : null;
}
