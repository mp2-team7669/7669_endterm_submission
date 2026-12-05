import { commands } from "./bindings";
import type { Platform, SessionRecent } from "./types";

/** Calls a sidecar method through Rust's backend_call. */
async function sidecar<T>(method: string, params: object): Promise<T> {
  try {
    return JSON.parse(await commands.backendCall(method, JSON.stringify(params))) as T;
  } catch (e) {
    // Rust serializes AppError as an object. Send a real Error across Comlink.
    if (e instanceof Error) throw e;
    if (typeof e === "object" && e !== null && "message" in e && typeof e.message === "string") {
      throw new Error(e.message);
    }
    throw new Error(typeof e === "string" ? e : "The desktop backend call failed.");
  }
}

const num = (x: number | null | undefined): x is number => typeof x === "number" && Number.isFinite(x);

/** specta types every f64 as `number | null`: rows without their numbers are dropped. */
function toRecent(r: { turns: { turn: number | null; intents: string[]; outcome: string; mentionSeqs: (number | null)[] }[]; mentions: { seq: number | null; turn: number | null; kind: string; value: string; linkedTo: number | null }[] }): SessionRecent {
  return {
    turns: r.turns.filter((t) => num(t.turn)).map((t) => ({ turn: t.turn as number, intents: t.intents, outcome: t.outcome, mentionSeqs: t.mentionSeqs.filter(num) })),
    mentions: r.mentions.filter((m) => num(m.seq) && num(m.turn)).map((m) => ({ seq: m.seq as number, turn: m.turn as number, kind: m.kind, value: m.value, linkedTo: num(m.linkedTo) ? m.linkedTo : null })),
  };
}

/** Explicit user actions; credentials are never persisted in the webview. */
export const localStorageAccess = {
  status: commands.storageStatus,
  create: commands.createStorageProfile,
  unlock: commands.unlockStorage,
  lock: commands.lockStorage,
  changePassword: commands.changeStoragePassword,
};

/**
 * Real Platform. Must be created on the main thread: Tauri's invoke() does not
 * work inside workers. The frontend hands it to the agent worker as a Comlink proxy.
 */
export function createTauriPlatform(): Platform {
  return {
    wallet: {
      async listWallets() {
        return commands.listWallets();
      },
      async getAccounts(walletId) {
        return commands.getAccounts(walletId);
      },
      async unlockedAddresses() {
        const wallets = await sidecar<{ name: string; unlocked?: boolean }[]>("wallet.list", {});
        const out: string[] = [];
        for (const w of wallets.filter((x) => x.unlocked)) {
          const view = await sidecar<{ accounts?: { address?: unknown }[] }>("wallet.accounts", { name: w.name });
          for (const a of view.accounts ?? []) if (typeof a.address === "string") out.push(a.address);
        }
        return out;
      },
      async policy(wallet) {
        const p = await commands.walletPolicyGet(wallet);
        return { maxPerTxWei: p.maxPerTxWei, isDefault: p.isDefault };
      },
    },
    signing: {
      async requestSignature() {
        throw new Error("not implemented: request_signature command");
      },
    },
    llm: {
      async plan() {
        throw new Error("not implemented: plan command");
      },
    },
    storage: {
      async get<T>(key: string) {
        const value = await commands.storageGet(key);
        return value === null ? null : (JSON.parse(value) as T);
      },
      async set<T>(key: string, value: T) {
        await commands.storageSet(key, JSON.stringify(value));
      },
    },
    rpc: {
      transactionStatus: (hash) => sidecar("send.status", { hash }),
      resolveEns: (name) => sidecar("network.resolveEns", { name }),
      async request(method, params) {
        return sidecar("network.read", { method, params });
      },
    },
    security: {
      config: () => sidecar("security.config", {}),
      guard: (text, stage) => sidecar("security.guard", { text, stage }),
      align: (trace) => sidecar("security.align", { trace }),
    },
    drafts: {
      quoteSwap: (req) => sidecar("swap.quote", req),
      prepareSend: (req) => sidecar("send.prepare", req),
      // Rust makes it atomic when the sender is the Agent Account (commands/batch.rs prepare_swap).
      prepareSwap: (req) => sidecar("swap.prepare", req),
      prepareBatch: (req) => sidecar("batch.prepare", req),
      agentStatus: (req) => sidecar("wallet.agentStatus", req),
    },
    web: {
      search: (query) => sidecar("web.search", { query }),
    },
    prices: {
      get: () => sidecar("price.get", {}),
      rates: (currency) => sidecar("fx.rates", { currency }),
    },
    schedules: {
      list: () => commands.listSchedules(),
    },
    stealth: {
      meta: (wallet) => sidecar("stealth.meta", { wallet }),
      lookup: (contact) => sidecar("stealth.lookup", { contact }),
      scan: (wallet) => sidecar("stealth.scan", { wallet }),
      list: (wallet) => sidecar("stealth.list", { wallet }),
    },
    pool: {
      state: async () => JSON.parse(await commands.poolState()),
      withdrawalState: async () => JSON.parse(await commands.poolWithdrawalState()),
      pending: async (wallet) => JSON.parse(await commands.poolPending(wallet)),
      reconcile: async (wallet) => JSON.parse(await commands.poolReconcile(wallet)),
    },
    llmRemote: {
      complete: (req) => sidecar("llm.complete", req),
      warm: () => sidecar("llm.warm", {}),
      clearContext: async () => void (await sidecar("llm.clearContext", {}).catch(() => {})),
    },
    transactions: {
      listTracked: (chainId, account) => commands.listTrackedTransactions(chainId, account),
      listIncoming: (chainId, account) => commands.listIncomingTransfers(chainId, account),
      monitoredSince: (chainId, account) => commands.monitoredAccountSince(chainId, account),
    },
    market: {
      history: (symbol, range) => sidecar("market.history", { symbol, range }),
    },
    priceAlerts: {
      list: () => commands.priceAlertList(),
      create: (token, direction, threshold, currency) => commands.priceAlertCreate(token, direction, threshold, currency),
      update: (id, direction, threshold) => commands.priceAlertUpdate(id, direction, threshold),
      delete: (id) => commands.priceAlertDelete(id),
    },
    reminders: {
      create: (input) => commands.reminderCreate(input.title, input.startLocal, input.timezone, input.rrule),
    },
    pause: {
      status: () => sidecar("pause.status", {}),
    },
    preferences: {
      get: () => commands.preferencesGet(),
      set: async (key, value) => void (await commands.preferencesSet(key, value)),
      clear: async (key) => void (await commands.preferencesClear(key)),
    },
    documents: {
      take: (handle, sessionId) => commands.documentsTake(handle, sessionId),
      dismiss: async (handle) => void (await commands.documentsDismiss(handle)),
    },
    contacts: {
      list: () => commands.listContacts(),
      add: (name, address, chainId) => commands.addContact(name, address, chainId),
      counterparties: () => commands.contactCounterparties(),
    },
    contactOrigins: {
      mark: (contactId) => commands.contactOriginMark(contactId),
      list: () => commands.contactOriginList(),
      confirm: (contactId) => commands.contactOriginConfirm(contactId),
    },
    sessionMemory: {
      start: async (id, retentionMs) => void (await commands.sessionStart(id, retentionMs)),
      touch: (id, retentionMs) => commands.sessionTouch(id, retentionMs),
      end: (id) => commands.sessionEnd(id),
      addMentions: async (id, turn, mentions) => (await commands.sessionAddMentions(id, turn, mentions.map((m) => ({ kind: m.kind, value: m.value, linkedTo: m.linkedTo ?? null })))).filter(num),
      addTurn: async (id, turn, intents, outcome, seqs) => void (await commands.sessionAddTurn(id, turn, intents, outcome, seqs)),
      recent: async (id, windowTurns) => toRecent(await commands.sessionRecent(id, windowTurns)),
    },
    safetyPreferences: {
      get: () => commands.safetyPrefsGet(),
      // SG-10: the agent's platform saves as "chat" only, which Rust lets tighten, never loosen. A loosening is
      // saved by the chat card's Confirm on the main thread (features/settings applySafetyLoosen).
      set: (key, valueJson) => commands.safetyPrefsSet(key, valueJson, "chat"),
    },
    followedTokens: {
      get: () => commands.getFollowedTokens(),
      follow: (chainId, address, symbol, decimals) => commands.followToken(chainId, address, symbol, decimals),
      unfollow: (chainId, address) => commands.unfollowToken(chainId, address),
      listUnlisted: () => commands.listUnlistedTokens(),
      dismissUnlisted: (chainId, address) => commands.dismissUnlistedToken(chainId, address),
    },
  };
}
