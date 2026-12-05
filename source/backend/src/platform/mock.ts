import type { Account, ContactOrigin, ContactRow, Platform, SafetyPreferenceRow, SessionMention, SessionTurn, PreferenceKey, WalletSummary } from "./types";
import type { SignatureResult, TxProposal } from "../schemas";
import type { RpcClient } from "../chain/rpc";
import { runAlignmentCheck } from "../security/alignmentCheck";
import { runPromptGuard } from "../security/promptGuard";
import { DEFAULT_CONFIG } from "../security/switches";

export interface MockPlatformOptions {
  wallets?: WalletSummary[];
  /** Attached documents by handle, as Rust's documents_take would hand them over (single use, session-bound). */
  documents?: Record<string, { sessionId: string; docKey: string; extraction: unknown }>;
  /** Platform.wallet.policy. Without it the method is absent, as on an older host. */
  walletPolicy?: NonNullable<Platform["wallet"]["policy"]>;
  /** Returned by llm.plan(). Defaults to "{}". */
  planResponse?: string | ((prompt: string, jsonSchema: object) => string);
  /** Decide how a signature request ends. Defaults to approving with a dummy signature. */
  onSignatureRequest?: (proposal: TxProposal) => SignatureResult;
  /** Answers Platform.rpc.request (e.g. tests/mockRpc.ts). Without it, rpc calls fail. */
  rpc?: RpcClient;
  /** Replaces Platform.security. By default every stage reports "off" (did not run). */
  security?: Partial<Platform["security"]>;
  /** Replaces Platform.drafts. Without it, each method fails. */
  drafts?: Partial<Platform["drafts"]>;
  /** Replaces Platform.web. Without it, search fails. */
  web?: Partial<Platform["web"]>;
  /** Replaces Platform.prices. Without it, get fails. */
  prices?: Partial<Platform["prices"]>;
  /** Platform.schedules. Without it, list fails. */
  schedules?: Partial<NonNullable<Platform["schedules"]>>;
  /** Platform.llmRemote. Without it, complete reports the assistant unreachable (never a real call). */
  llmRemote?: Partial<NonNullable<Platform["llmRemote"]>>;
  /** Platform.transactions. Without it, listTracked fails (listIncoming / monitoredSince are left out). */
  transactions?: Partial<NonNullable<Platform["transactions"]>>;
  /** Platform.market (price charts). Without it, there is none. */
  market?: NonNullable<Platform["market"]>;
  /** Platform.priceAlerts. Without it, there is none (alert messages go to the turn). */
  priceAlerts?: NonNullable<Platform["priceAlerts"]>;
  /** Platform.reminders. Without it, reminder requests follow the usual agent route. */
  reminders?: NonNullable<Platform["reminders"]>;
  /** Platform.pool. Without it, Privacy Pool chat queries report unavailable. */
  pool?: NonNullable<Platform["pool"]>;
  /** Platform.stealth. Without it, stealth chat commands report unavailable. */
  stealth?: NonNullable<Platform["stealth"]>;
  /** Platform.followedTokens. Without it, followed-token chat commands fall through. */
  followedTokens?: NonNullable<Platform["followedTokens"]>;
  /** Platform.pause. Without it, the emergency stop is off. */
  paused?: boolean;
  /** Platform.preferences. Without it, an in-memory store (no format checks: those are Rust's). */
  preferences?: Partial<NonNullable<Platform["preferences"]>>;
  /** Platform.contacts. Without it, an in-memory address book seeded with `contactRows` (no format checks: those are Rust's). */
  contacts?: Partial<NonNullable<Platform["contacts"]>>;
  contactRows?: ContactRow[];
  /** Platform.contacts.counterparties without `contacts.counterparties`: these addresses (default none). */
  counterparties?: string[];
  /** Platform.contactOrigins. Without it, an in-memory table seeded with `contactOrigins`. */
  origins?: Partial<NonNullable<Platform["contactOrigins"]>>;
  contactOrigins?: ContactOrigin[];
  /** Platform.sessionMemory. Without it, an in-memory store with the Rust rules (one session, expiry). */
  sessionMemory?: Partial<NonNullable<Platform["sessionMemory"]>>;
  /** Platform.safetyPreferences. Without it, an in-memory table with the Rust rules (stricter only from chat). */
  safetyPreferences?: Partial<NonNullable<Platform["safetyPreferences"]>>;
  safetyRows?: SafetyPreferenceRow[];
  /** Clock for the in-memory session memory (expiry). */
  now?: () => number;
  /** Platform.wallet.unlockedAddresses. Without it, the method is absent. */
  unlockedAddresses?: () => Promise<string[]>;
}

export type MockPlatform = Platform & {
  /** Every proposal sent to signing, in order, for assertions. */
  signatureRequests: TxProposal[];
  /** Every prompt sent to the planner, in order. */
  planPrompts: string[];
};

const noModel = async (): Promise<never> => {
  throw new Error("mock platform has no security model");
};
const noDrafts = async (): Promise<never> => {
  throw new Error("mock platform has no drafts");
};

/** In-memory Platform. Every test uses this, so the agent runs in Node with no app, Rust or wallet. */
export function createMockPlatform(opts: MockPlatformOptions = {}): MockPlatform {
  const wallets = opts.wallets ?? [];
  const store = new Map<string, string>();
  const signatureRequests: TxProposal[] = [];
  const planPrompts: string[] = [];
  const prefs = new Map<PreferenceKey, string>();
  const contactRows: ContactRow[] = structuredClone(opts.contactRows ?? []);
  /** Attachments by handle (tests): taken once, only by their own session. */
  const docs = new Map(Object.entries(opts.documents ?? {}));
  const counterpartyRows: string[] = [...(opts.counterparties ?? [])];
  const origins: ContactOrigin[] = structuredClone(opts.contactOrigins ?? []);
  const clock = opts.now ?? Date.now;
  const safetyRows: SafetyPreferenceRow[] = structuredClone(opts.safetyRows ?? []);
  let chat: { id: string; expiresAt: number; mentions: SessionMention[]; turns: SessionTurn[] } | null = null;
  const live = (id: string) => {
    if (chat && chat.expiresAt <= clock()) chat = null;
    return chat && chat.id === id ? chat : null;
  };

  return {
    signatureRequests,
    planPrompts,
    wallet: {
      async listWallets() {
        return structuredClone(wallets);
      },
      async getAccounts(walletId: string): Promise<Account[]> {
        const w = wallets.find((w) => w.id === walletId || w.name === walletId);
        if (!w) throw new Error(`wallet not found: '${walletId}'`);
        return structuredClone(w.accounts);
      },
      ...(opts.unlockedAddresses ? { unlockedAddresses: opts.unlockedAddresses } : {}),
      ...(opts.walletPolicy ? { policy: opts.walletPolicy } : {}),
    },
    signing: {
      async requestSignature(proposal) {
        signatureRequests.push(proposal);
        return opts.onSignatureRequest?.(proposal) ?? { signature: "0x00" };
      },
    },
    llm: {
      async plan(prompt, jsonSchema) {
        planPrompts.push(prompt);
        const r = opts.planResponse ?? "{}";
        return typeof r === "function" ? r(prompt, jsonSchema) : r;
      },
    },
    storage: {
      async get<T>(key: string) {
        const v = store.get(key);
        return v === undefined ? null : (JSON.parse(v) as T);
      },
      async set<T>(key: string, value: T) {
        store.set(key, JSON.stringify(value));
      },
    },
    rpc: {
      async request(method, params) {
        if (!opts.rpc) throw new Error("mock platform has no rpc");
        return opts.rpc.request(method, params);
      },
    },
    security: {
      config: opts.security?.config ?? (async () => structuredClone(DEFAULT_CONFIG)),
      guard:
        opts.security?.guard ??
        ((text, stage) =>
          runPromptGuard(
            noModel,
            text,
            stage,
            "off",
            stage === "prompt_guard_tool_output" ? (DEFAULT_CONFIG.toolGuard ?? DEFAULT_CONFIG.promptGuard) : DEFAULT_CONFIG.promptGuard,
          )),
      align: opts.security?.align ?? ((trace) => runAlignmentCheck(noModel, trace, "off", DEFAULT_CONFIG.alignmentCheck)),
    },
    drafts: {
      quoteSwap: opts.drafts?.quoteSwap ?? noDrafts,
      prepareSend: opts.drafts?.prepareSend ?? noDrafts,
      prepareSwap: opts.drafts?.prepareSwap ?? noDrafts,
      // Optional on Platform: left out unless a test gives them (no Agent Account batches by default).
      ...(opts.drafts?.prepareBatch ? { prepareBatch: opts.drafts.prepareBatch } : {}),
      ...(opts.drafts?.agentStatus ? { agentStatus: opts.drafts.agentStatus } : {}),
    },
    web: {
      search:
        opts.web?.search ??
        (async () => {
          throw new Error("mock platform has no web search");
        }),
    },
    prices: {
      get:
        opts.prices?.get ??
        (async () => {
          throw new Error("mock platform has no prices");
        }),
      ...(opts.prices?.rates ? { rates: opts.prices.rates } : {}),
    },
    schedules: {
      list:
        opts.schedules?.list ??
        (async () => {
          throw new Error("mock platform has no schedules");
        }),
    },
    llmRemote: {
      complete:
        opts.llmRemote?.complete ??
        (async () => ({ ok: false, error: { kind: "network", retryable: false, message: "mock platform has no LLM" }, latencyMs: 0 })),
      warm: opts.llmRemote?.warm ?? (async () => ({ tor: "failed", node: { configured: false, connection: "closed" }, attested: {} })),
    },
    transactions: {
      listTracked:
        opts.transactions?.listTracked ??
        (async () => {
          throw new Error("mock platform has no tracked transactions");
        }),
      ...(opts.transactions?.listIncoming ? { listIncoming: opts.transactions.listIncoming } : {}),
      ...(opts.transactions?.monitoredSince ? { monitoredSince: opts.transactions.monitoredSince } : {}),
    },
    ...(opts.market ? { market: opts.market } : {}),
    ...(opts.priceAlerts ? { priceAlerts: opts.priceAlerts } : {}),
    ...(opts.reminders ? { reminders: opts.reminders } : {}),
    pause: {
      status: async () => ({ paused: opts.paused ?? false }),
    },
    preferences: {
      get: opts.preferences?.get ?? (async () => Object.fromEntries(prefs)),
      set: opts.preferences?.set ?? (async (key, value) => void prefs.set(key, value)),
      clear: opts.preferences?.clear ?? (async (key) => void prefs.delete(key)),
    },
    documents: {
      async take(handle, sessionId) {
        const d = docs.get(handle);
        if (!d || d.sessionId !== sessionId) throw new Error("doc.handle_invalid");
        docs.delete(handle);
        return { docKey: d.docKey, extraction: d.extraction };
      },
      async dismiss(handle) {
        docs.delete(handle);
      },
    },
    contacts: {
      list: opts.contacts?.list ?? (async () => structuredClone(contactRows)),
      add:
        opts.contacts?.add ??
        (async (name, address, chainId) => {
          const row: ContactRow = { id: `c${contactRows.length + 1}`, name, address, chainId, createdAt: Date.now(), updatedAt: Date.now() };
          contactRows.push(row);
          return structuredClone(row);
        }),
      counterparties: opts.contacts?.counterparties ?? (async () => [...counterpartyRows]),
    },
    contactOrigins: {
      mark:
        opts.origins?.mark ??
        (async (contactId) => {
          if (!contactRows.some((r) => r.id === contactId)) throw new Error("Unknown contact.");
          let o = origins.find((x) => x.contactId === contactId);
          if (!o) origins.push((o = { contactId, source: "chat", addedAt: Date.now(), confirmedAt: null }));
          return structuredClone(o);
        }),
      list: opts.origins?.list ?? (async () => structuredClone(origins)),
      confirm:
        opts.origins?.confirm ??
        (async (contactId) => {
          const o = origins.find((x) => x.contactId === contactId && x.source === "chat");
          if (!o) throw new Error("Unknown contact.");
          o.confirmedAt ??= Math.max(Date.now(), o.addedAt ?? 0);
          return structuredClone(o);
        }),
    },
    safetyPreferences: {
      get: opts.safetyPreferences?.get ?? (async () => structuredClone(safetyRows).sort((a, b) => a.key.localeCompare(b.key))),
      set:
        opts.safetyPreferences?.set ??
        (async (key, valueJson, source) => {
          const value: unknown = JSON.parse(valueJson);
          const isWei = key === "warn_above_wei";
          if (isWei ? typeof value !== "string" || !/^(?:0|[1-9]\d{0,37})$/u.test(value) : typeof value !== "boolean") throw new Error("That value doesn't fit this safety setting.");
          const old = safetyRows.find((r) => r.key === key);
          if (source === "chat") {
            const prev: unknown = old ? JSON.parse(old.valueJson) : null;
            const looser = value === false || (isWei && typeof prev === "string" && BigInt(value as string) > BigInt(prev));
            if (looser) throw new Error("A safety setting can only be made stricter from chat.");
          }
          const row = { key, valueJson: JSON.stringify(value), source, updatedAt: clock() };
          if (old) Object.assign(old, row);
          else safetyRows.push(row);
          return { ...row };
        }),
    },
    sessionMemory: {
      start:
        opts.sessionMemory?.start ??
        (async (id, retentionMs) => {
          if (!live(id)) chat = { id, expiresAt: clock() + retentionMs, mentions: [], turns: [] };
          else chat!.expiresAt = clock() + retentionMs;
        }),
      touch:
        opts.sessionMemory?.touch ??
        (async (id, retentionMs) => {
          const c = live(id);
          if (c) c.expiresAt = clock() + retentionMs;
          return c !== null;
        }),
      end:
        opts.sessionMemory?.end ??
        (async (id) => {
          const had = live(id) !== null;
          if (had) chat = null;
          return had;
        }),
      addMentions:
        opts.sessionMemory?.addMentions ??
        (async (id, turn, items) => {
          const c = live(id);
          if (!c) throw new Error("Unknown or expired session.");
          const seqs: number[] = [];
          for (const m of items) {
            if (m.linkedTo != null && !c.mentions.some((x) => x.seq === m.linkedTo && x.kind === "person")) throw new Error("A mention can only link to a person mentioned earlier in the same session.");
            const seq = c.mentions.length;
            c.mentions.push({ seq, turn, kind: m.kind, value: m.value.trim(), linkedTo: m.linkedTo ?? null });
            seqs.push(seq);
          }
          return seqs;
        }),
      addTurn:
        opts.sessionMemory?.addTurn ??
        (async (id, turn, intents, outcome, mentionSeqs) => {
          const c = live(id);
          if (!c) throw new Error("Unknown or expired session.");
          if (c.turns.some((t) => t.turn === turn)) throw new Error("turn exists");
          c.turns.push({ turn, intents: [...intents], outcome, mentionSeqs: [...mentionSeqs] });
        }),
      recent:
        opts.sessionMemory?.recent ??
        (async (id, windowTurns) => {
          const c = live(id);
          if (!c) return { turns: [], mentions: [] };
          const turns = [...c.turns].sort((a, b) => a.turn - b.turn).slice(-windowTurns);
          const first = turns[0]?.turn;
          if (first === undefined) return { turns: [], mentions: [] };
          const inWindow = c.mentions.filter((m) => m.turn >= first);
          const linked = new Set(inWindow.flatMap((m) => (m.linkedTo === null ? [] : [m.linkedTo])));
          const mentions = c.mentions.filter((m) => m.turn >= first || linked.has(m.seq));
          return structuredClone({ turns, mentions });
        }),
    },
    ...(opts.followedTokens ? { followedTokens: opts.followedTokens } : {}),
    ...(opts.pool ? { pool: opts.pool } : {}),
    ...(opts.stealth ? { stealth: opts.stealth } : {}),
  };
}
