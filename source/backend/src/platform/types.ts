import type { Account, Contact as ContactRow, ContactOrigin, IncomingTransferView, PriceAlertView, ScheduleView_Serialize, TrackedTransaction_Serialize, WalletSummary } from "./bindings";
import type { ChartRange, FxRates, MarketHistory, MarketSymbol } from "../market/schema";
import type { LlmRequestWire, LlmResponse, LlmStatus } from "../schemas/harness";
import type { SignatureResult, TxProposal } from "../schemas";
import type { AlignmentResult, Trace } from "../security/alignmentCheck";
import type { GuardResult } from "../security/promptGuard";
import type { SecurityConfig } from "../security/switches";
import type { Quote } from "../swap/aggregator";
import type { publicView } from "../swap/execute";
import type { Price } from "../prices/feed";
import type { SearchResult } from "../web/search";

export type { Account, WalletSummary } from "./bindings";

/** One price alert as Rust's price_alert_* commands return it (goal 261130-price-alerts). */
export type PriceAlert = PriceAlertView;

/** A text-only personal reminder held by the separate reminder helper, never in wallet storage. */
export interface Reminder {
  id: string;
  title: string;
  status: string;
  rrule: string | null;
  startLocal: string;
  timezone: string;
  nextDueMs: number | null;
  missedPolicy: string;
}

/** The desktop command persisted a reminder and tried to enable its separate background service. */
export interface ReminderCreateResult {
  reminder: Reminder;
  backgroundDelivery: boolean;
}

/** One scheduled payment as Rust's list_schedules returns it: public data and limits, never credentials. */
export type ScheduleSummary = ScheduleView_Serialize;

/** One tracked transaction as Rust's list_tracked_transactions returns it (public chain data only). */
export type TrackedTx = TrackedTransaction_Serialize;

/** The fields of the sidecar's send.prepare result (bridge.ts sendView) that the agent uses. */
export interface SendDraft {
  id: string;
  /** CAIP-2, e.g. "eip155:11155111". */
  chainId: string;
  from: string;
  to: string;
  /** Amount as a decimal string (ETH or ERC-20 token). */
  amount: string;
  amountWei: string;
  /** Optional token symbol (defaults to "ETH"). */
  token?: string;
  /** ETH decimal strings from send.prepare (bridge sendView): the likely fee and the most it can cost (XI-06r). */
  estimatedFee?: string;
  maxFee?: string;
  expiresAt: number;
}

/** The sidecar's swap.prepare result (swap/execute.ts publicView). */
export type SwapDraft = ReturnType<typeof publicView> & { execution?: "atomic" };

/** The Rust/Node batch.prepare result (BatchPreview). */
export interface BatchDraft {
  id: string;
  from: string;
  kind: "plain" | "upgrade" | "revoke";
  expiresAt: number;
  nonce: number;
  feeReserveWei: string;
  payments: Array<{ to: string; asset: string; amount: string; how: string }>;
  totals: Record<string, string>;
  publicRecipients: string[];
}

/**
 * Everything the agent needs from the outside world. The real implementation
 * (tauri.ts) calls Rust; the mock (mock.ts) runs in memory for tests.
 */
export interface Platform {
  wallet: {
    listWallets(): Promise<WalletSummary[]>;
    getAccounts(walletId: string): Promise<Account[]>;
    /**
     * Account addresses belonging to wallets opened for this session. Optional; addresses only.
     */
    unlockedAddresses?(): Promise<string[]>;
    /**
     * The wallet's per-transaction spending limit as Rust signs and enforces it (wallet_policy_get).
     * `isDefault`: no limit of its own was set. Optional (older hosts, tests).
     */
    policy?(wallet: string): Promise<{ maxPerTxWei: string; isDefault: boolean }>;
  };
  signing: {
    // Rust re-decodes, checks policy and shows the native confirmation
    requestSignature(proposal: TxProposal): Promise<SignatureResult>;
  };
  llm: {
    plan(prompt: string, jsonSchema: object): Promise<string>;
  };
  storage: {
    get<T>(key: string): Promise<T | null>;
    set<T>(key: string, value: T): Promise<void>;
  };
  rpc: {
    // Read-only JSON-RPC through the app's own RPC (same node and mode as the UI).
    // Only methods in chain/readRpc.ts READ_METHODS are accepted.
    request(method: string, params: unknown[]): Promise<unknown>;
    resolveEns?(name: string): Promise<string | null>;
    transactionStatus?(hash: string): Promise<{
      outcome: import("../chain/watch").WatchOutcome;
      confirmations: number;
      required: number;
      blockNumber: string | null;
      receipt: { fee: string } | null;
    }>;
  };
  security: {
    // Security stages that need local models (steps 2 and 7). They run in the sidecar.
    // A missing model never blocks: the result says failedOpen instead (walkaway test).
    config(): Promise<SecurityConfig>;
    guard(text: string, stage: GuardResult["stage"]): Promise<GuardResult>;
    align(trace: Trace): Promise<AlignmentResult>;
  };
  drafts: {
    // The only non-read sidecar methods the agent can reach. Nothing here signs or broadcasts:
    // sign, broadcast, unlock and showPhrase stay UI-only. Prepare needs the wallet unlocked.
    quoteSwap(req: { tokenIn: string; tokenOut: string; amountIn: string; slippageBps: number }): Promise<Quote>;
    /**
     * `document`: the payment comes from an attached invoice; Rust refuses it unless `to` is that invoice's payee
     * (spec document-attachments §2.2.10).
     */
    prepareSend(req: { wallet: string; from: string; to: string; amount: string; token?: string; document?: { sessionId: string; docKey: string } }): Promise<SendDraft>;
    prepareSwap(req: { wallet: string; from: string; tokenIn: string; tokenOut: string; amountIn: string; slippageBps: number }): Promise<SwapDraft>;
    prepareBatch?(req: {
      wallet: string;
      payments: Array<{
        recipient: { contact: string } | { address: string };
        asset: string;
        amount: { fixed: string };
      }>;
      stealth?: boolean;
    }): Promise<BatchDraft>;
    /** `wallet.agentStatus`: the wallet's Agent Account (the batch payer), its delegation and ETH balance in wei. */
    agentStatus?(req: { wallet: string }): Promise<{ address: string; balanceWei: string; enabled: boolean }>;
  };
  web: {
    // Web search in the sidecar (web/search.ts). The app asks the user first which provider (lib/webSearchChoice.ts).
    search(query: string): Promise<SearchResult[]>;
  };
  prices: {
    // Latest USD prices of ETH, WETH, USDT, USDC, DAI from the sidecar's Coinbase feed (prices/feed.ts).
    get(): Promise<{ prices: Price[] }>;
    /** USD -> `currency` rates (the sidecar's fx.rates: public, the same for everyone). Optional. */
    rates?(currency: string): Promise<FxRates>;
  };
  /**
   * Stealth addresses (ERC-5564 / ERC-6538), read/scan only in the pipeline. Optional.
   */
  stealth?: {
    meta(wallet: string): Promise<{ meta: string; main: string; registered: boolean; registeredOther: boolean }>;
    lookup(contact: string): Promise<{ contact: string; address: string; meta: string | null }>;
    scan(wallet: string): Promise<{ from: number; to: number; head: number; found: number; done: boolean }>;
    list(wallet: string): Promise<{ found: Array<{ address: string; block: number; txHash: string; balanceWei: string; spent: boolean }> }>;
  };
  /**
   * Privacy Pools v2 (Sepolia), read-only status/reconcile in the pipeline.
   * Never exposes PINs, commitments, note secrets, or proof inputs.
   */
  pool?: {
    state(): Promise<{
      chainId: number;
      blockNumber: number;
      depositEnabled: boolean;
      minimumDepositWei: string;
      vettingFeeBps: number;
    }>;
    withdrawalState(): Promise<{
      blockNumber: number;
      vaultPaused: boolean;
      aspStatus: "ready" | "unavailable";
      aspError?: string;
    }>;
    pending(wallet: string): Promise<
      { stage: "signed" | "released"; transaction: { hash: string; from: string; to: string; nonce: number } } | null
    >;
    reconcile(wallet: string): Promise<{ kind?: string; target?: string; hash?: string; status: string; detail?: string }>;
  };
  /**
   * Scheduled payments, read-only (Rust list_schedules), for the harness fast path (view_schedules).
   * Optional: a Platform without it makes view_schedules fall through to the LLM path.
   */
  schedules?: {
    list(): Promise<ScheduleSummary[]>;
  };
  /**
   * Step 6: the LLM (NEAR AI Cloud over Tor), called in the sidecar (`llm.complete`), which holds the
   * API key and the Tor client. Requests must be masked (toLlm); the sidecar scans them again.
   * Not Platform.llm.plan, which stays as it is.
   */
  llmRemote?: {
    complete(req: LlmRequestWire): Promise<LlmResponse>;
    /** Bootstraps Tor and checks the models' attestation. Sends no prompt. Call once at app start. */
    warm(): Promise<LlmStatus>;
    /** Disposes active local LLM context (KV cache) on session wipe so no session tokens remain in memory. */
    clearContext?(): Promise<void>;
  };
  /** Transactions the app tracks (Rust list_tracked_transactions), read-only: history and "my latest transaction". */
  transactions?: {
    listTracked(chainId: string, account: string): Promise<TrackedTx[]>;
    /** Received payments (Rust list_incoming_transfers), for P&L. Optional: without it P&L sees no receives. */
    listIncoming?(chainId: string, account: string): Promise<IncomingTransferView[]>;
    /** When PAWS first saw the account (Rust monitored_account_since, Unix ms), for P&L's estimated cost. */
    monitoredSince?(chainId: string, account: string): Promise<number | null>;
  };
  /**
   * Price alerts in the encrypted local database (Rust price_alert_*; goal 261130-price-alerts). Rust checks
   * every value. Optional: without it, alert messages go to the turn as before.
   */
  priceAlerts?: {
    list(): Promise<PriceAlert[]>;
    create(token: string, direction: string, threshold: string, currency: string): Promise<PriceAlert>;
    update(id: string, direction: string, threshold: string): Promise<PriceAlert | null>;
    delete(id: string): Promise<boolean>;
  };
  /**
   * Text-only reminders owned by the isolated `paws-reminders` helper. The helper's own per-user
   * service delivers them while the desktop app is closed; it has no wallet, signing or network access.
   */
  reminders?: {
    create(input: { title: string; startLocal: string; timezone: string; rrule: string | null }): Promise<ReminderCreateResult>;
  };
  /** Public price charts (the sidecar's market.history, over Tor): the same request for everyone. For P&L. */
  market?: {
    history(symbol: MarketSymbol, range: ChartRange): Promise<MarketHistory>;
  };
  /** The emergency stop as the sidecar enforces it (sends and swaps refuse while it is on). */
  pause?: {
    status(): Promise<{ paused: boolean }>;
  };
  /**
   * The saved settings the agent may suggest from chat (Rust preferences_*: encrypted, and checked
   * natively: three capital letters, CAIP-2, CAIP-10). All three fail while local data is locked.
   */
  preferences?: {
    get(): Promise<Partial<Record<PreferenceKey, string>>>;
    set(key: PreferenceKey, value: string): Promise<void>;
    clear(key: PreferenceKey): Promise<void>;
  };
  /**
   * The encrypted address book (Rust list_contacts / add_contact). Both fail while local data is
   * locked. Optional: without it the app agent has an empty address book.
   * Names and addresses are shown to the user only; they never reach a model (toLlm()).
   */
  /**
   * Documents the user attached (Rust document_pick / documents_take, spec document-attachments §2.2.4): the
   * extraction is taken once by handle, bound to the session. Optional: without it attachments are refused.
   */
  documents?: {
    take(handle: string, sessionId: string): Promise<{ docKey: string; extraction: unknown }>;
    dismiss(handle: string): Promise<void>;
  };
  contacts?: {
    list(): Promise<ContactRow[]>;
    /** `chainId` is CAIP-2, e.g. "eip155:11155111". */
    add(name: string, address: string, chainId: string): Promise<ContactRow>;
    /**
     * Addresses the user has sent to, pays on a schedule or received from (Rust contact_counterparties):
     * public 0x addresses only, for the contacts-from-chat look-alike check. Optional: without it,
     * contacts from chat aren't saved (that check fails closed).
     */
    counterparties?(): Promise<string[]>;
  };
  /**
   * Which contacts were added from chat (Rust contact_origin_mark / contact_origin_list, table
   * contact_origins). Both fail while local data is locked. Optional: without it, chat-added contacts
   * are saved but not marked, and the review card can't say "added from chat".
   */
  contactOrigins?: {
    /** Marks an existing contact as added from chat; marking twice keeps the first row. */
    mark(contactId: string): Promise<ContactOrigin>;
    list(): Promise<ContactOrigin[]>;
    /**
     * The user approved this chat-added contact on its card (Rust contact_origin_confirm): sets
     * confirmedAt once. Fails for an unknown contact or one not added from chat. Optional: without it
     * the contact is saved but stays "not confirmed".
     */
    confirm?(contactId: string): Promise<ContactOrigin>;
  };
  /**
   * Session memory of the current chat (Rust session_* commands, tables recovery_session,
   * session_mentions, session_turns). All fail while local data is locked. Optional: without it the
   * app's chat has no memory and says so in `skipped`. Holds what the user typed as names, addresses,
   * ENS names and tokens, plus intents and outcomes; never message text, model text or amounts.
   */
  sessionMemory?: {
    /** Starts (or keeps) this chat's memory; any other chat's memory is deleted. */
    start(sessionId: string, retentionMs: number): Promise<void>;
    /** Extends the expiry; false if the session is gone (expired). */
    touch(sessionId: string, retentionMs: number): Promise<boolean>;
    /** Deletes the chat's memory (new chat). */
    end(sessionId: string): Promise<boolean>;
    /** Returns the new mentions' seqs. */
    addMentions(sessionId: string, turn: number, mentions: SessionMentionInput[]): Promise<number[]>;
    addTurn(sessionId: string, turn: number, intents: string[], outcome: SessionOutcome, mentionSeqs: number[]): Promise<void>;
    /** The last `windowTurns` turns (oldest first) and the mentions they added (plus linked persons). */
    recent(sessionId: string, windowTurns: number): Promise<SessionRecent>;
  };
  /**
   * Stricter-only safety settings (Rust safety_prefs_get / safety_prefs_set, table
   * safety_preferences). Both fail while local data is locked. From "chat" a looser value (a bool set
   * to false, a raised limit) is refused. Optional: without it, safety settings can't be saved from
   * chat and none are applied. These values never reach a model.
   */
  safetyPreferences?: {
    get(): Promise<SafetyPreferenceRow[]>;
    /** `valueJson`: a JSON bool, or a JSON string of decimal wei for warn_above_wei. */
    set(key: SafetyKey, valueJson: string, source: "chat" | "settings"): Promise<SafetyPreferenceRow>;
  };
  /**
   * User-followed ERC-20 token overrides and silently muted unlisted tokens (Rust tokens_*).
   * Locked local data fails closed; optional so tests or minimal platforms can omit it.
   */
  followedTokens?: {
    get(): Promise<FollowedTokensConfig>;
    follow(chainId: string, address: string, symbol: string | null, decimals: number | null): Promise<FollowedTokensConfig>;
    unfollow(chainId: string, address: string): Promise<FollowedTokensConfig>;
    listUnlisted(): Promise<UnlistedTokenEntry[]>;
    dismissUnlisted(chainId: string, address: string): Promise<UnlistedTokenEntry[]>;
  };
}

export interface FollowedTokenEntry {
  chainId: string;
  address: string;
  symbol: string | null;
  decimals: number | null;
}

export interface FollowedTokenRef {
  chainId: string;
  address: string;
}

export interface FollowedTokensConfig {
  added: FollowedTokenEntry[];
  removed: FollowedTokenRef[];
}

export interface UnlistedTokenEntry {
  chainId: string;
  address: string;
  displayAsset: string;
  lastAmount: string;
  sender: string;
  txHash: string;
  seenAt: number | null;
}

export type SafetyKey = "always_full_address" | "warn_above_wei" | "warn_new_recipient" | "light_client" | "stealth_payments";

export interface SafetyPreferenceRow {
  key: string;
  valueJson: string;
  source: string;
  updatedAt: number | null;
}

export type SessionMentionKind = "person" | "address" | "ens" | "token";
export type SessionOutcome = "answer" | "clarify" | "blocked" | "draft" | "schedule_form" | "error";

export interface SessionMentionInput {
  kind: SessionMentionKind;
  value: string;
  /** seq of a person of this session that this address / ENS belongs to. */
  linkedTo?: number | null;
}

export interface SessionMention {
  seq: number;
  turn: number;
  kind: string;
  value: string;
  linkedTo: number | null;
}

export interface SessionTurn {
  turn: number;
  intents: string[];
  outcome: string;
  mentionSeqs: number[];
}

export interface SessionRecent {
  turns: SessionTurn[];
  mentions: SessionMention[];
}

/** One saved contact as Rust's list_contacts / add_contact return it (0x hex address, CAIP-2 chain). */
export type { ContactRow };
/** One contact_origins row (ms times; confirmedAt null until confirmed). */
export type { ContactOrigin };

/** The `preferences` keys reachable from chat (the table's `language` and `auto_lock_minutes` are not). */
export type PreferenceKey = "display_currency" | "default_network" | "default_account";
