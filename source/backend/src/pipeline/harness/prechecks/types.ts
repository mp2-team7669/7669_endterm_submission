/**
 * Step 5 types (docs/tasks/harness-pipeline.md §4). Checks are pure: everything they need from the
 * outside world is collected first by gather.ts into a ChainState.
 *
 * A check's findings come in three lists:
 *   hard     the request can't go ahead: fixed reply with the reason, turn stops
 *   clarify  the request can go ahead once the user answers (unknown contact name, two contacts with
 *            that name, an amount in a currency with no live price): ask, and keep the request pending
 *   soft     shown word for word in the reply and on the review card; never sent to the LLM
 * `hard` and `soft` are the schema's PrecheckResult; `clarify` is kept apart so the orchestrator
 * can route it to the clarifying-question step instead of a refusal.
 */
import type { Contact } from "../../../contacts/types";
import type { HarnessContext, Issue, PrecheckResult, RecipientLabel } from "../../../schemas/harness";
import type { Leaf } from "../../../schemas/intent";
import type { SecurityConfig } from "../../../security/switches";

/** The slots of the current request (IntentTask.slots or the merged pending slots). */
export type SlotValues = Readonly<Record<string, { value: string }>>;

export interface RecipientState {
  /** What the user typed, by kind. */
  input: { kind: "address" | "ens" | "name"; value: string };
  /** Contacts with that name (kind "name" only). */
  matches: Contact[];
  /** The address it resolves to: the address itself, the ENS result, or the single contact match. Null if unresolved. */
  address: string | null;
  /** eth_getCode at `address`: "0x" for a plain account, null when it couldn't be read. */
  code: string | null;
  /** The saved contact with exactly this address. */
  contact: Contact | null;
  /** A saved contact this address only resembles (same first 4 and last 4 hex characters). */
  lookalike: Contact | null;
}

export type QuoteState =
  | { ok: true; amountOut: string; priceImpactPct: number | null; estimatedGas: number; routes: number }
  | { ok: false; reason: string };

/** Everything the checks read. `null` means "could not be read": a check then says nothing rather than guess. */
export interface ChainState {
  now: number;
  rpc: { reachable: boolean; chainId: number | null };
  /**
   * The app's emergency stop. DECISION(pause-source): the worker has no Platform member for it yet,
   * so the gatherer leaves it null and send.prepare / swap.prepare enforce it in the sidecar.
   */
  paused: boolean | null;
  /** Lower-case addresses of every account in the user's wallets. */
  ownAddresses: string[];
  recipient: RecipientState | null;
  /** Wei / smallest units. Key "ETH" or the token's upper-case symbol. */
  balances: Record<string, bigint | null>;
  /** Worst-case price per gas (2 x base fee + tip). */
  maxFeePerGas: bigint | null;
  /** Live USD prices by upper-case symbol; absent or null = no live price. */
  pricesUsd: Record<string, number | null>;
  quote: QuoteState | null;
}

export interface CheckInput {
  intent: Leaf;
  slots: SlotValues;
  /** Task flags from the intent layer (e.g. exact_output). */
  flags: readonly string[];
  /** The wallet and account selected in the UI. */
  ctx: HarnessContext | null;
  chain: ChainState;
  config: SecurityConfig;
}

export interface Findings {
  hard?: Issue[];
  soft?: Issue[];
  clarify?: Issue[];
}

export interface Check {
  name: string;
  run(input: CheckInput): Findings;
}

export interface ResolvedRecipient {
  address: string;
  label: RecipientLabel;
  /** The contact name or ENS name, for display only. */
  name: string | null;
}

export interface ResolvedAmount {
  /** Decimal string in `token`. */
  value: string;
  token: string;
  /** Set when the user gave a fiat amount and code converted it. */
  fromFiat: { currency: string; amount: string; priceUsd: number } | null;
}

export interface PrecheckReport extends PrecheckResult {
  clarify: Issue[];
  /** Values the checks resolved (recipient address, converted amount), for the plan and the review card. */
  resolved: { recipient: ResolvedRecipient | null; amount: ResolvedAmount | null };
  /** Names of the checks that ran, for the audit. */
  ran: string[];
}
