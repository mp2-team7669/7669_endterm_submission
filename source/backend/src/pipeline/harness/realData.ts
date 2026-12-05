/**
 * The v2 turn's data source (goal 261126-trial-pipeline). The trial pipeline read a synchronous demo
 * database; in the app it reads the user's real data through Platform instead.
 *
 *   refresh()           before each turn: local data only (wallet accounts, the encrypted address book,
 *                       tracked transactions, schedules, the emergency-stop state); nothing leaves
 *                       the device, so a blocked or simple message makes no network reads.
 *   ensureNetwork(i)    after Prompt Guard and the classifier, once per turn and only for intents that
 *                       need it: prices (the sidecar's feed) and balances (RPC over Tor).
 *   addContact()        records a contact from chat for its approval card (nothing is written here);
 *                       takeCandidates() hands them to the app agent; an existing contact is never changed.
 *   flush()             after the turn: returns what failed or was locked, for
 *                       skippedChecks; nothing is silently turned into empty data.
 *
 * The v2 code reads the snapshot with the same synchronous calls it used on the demo database.
 * Relation words ("friend", "daughter") have no column in the address book, so they are kept here for
 * the life of the agent (lost on restart).
 */
import { formatEther, formatUnits, getAddress } from "viem";
import { getEthBalance, getTokenBalances } from "../../chain/balances";
import { getChain, SEPOLIA, TOKEN_LISTS } from "../../chain/config";
import { createPlatformRpcClient } from "../../chain/readRpc";
import type { ContactCandidate } from "../../contacts/fromChat";
import type { Platform } from "../../platform/types";
import { buildRecords, type TrackedRow, type TxDetails, type TxRecord } from "../../portfolio/records";

/**
 * One balance read this turn. `ethBalance` / a token's `balance` hold "0" until a read succeeds, so a reply
 * must check this first: a failed or missing read is never shown as a zero balance.
 */
export type BalanceRead =
  | { status: "ok" }
  | { status: "error"; reason: "not_read" | "rpc_failed" | "account_unavailable" };

const READ_OK: BalanceRead = { status: "ok" };
const NOT_READ: BalanceRead = { status: "error", reason: "not_read" };
const RPC_FAILED: BalanceRead = { status: "error", reason: "rpc_failed" };

export interface V2Token {
  symbol: string;
  name: string;
  balance: string;
  decimals: number;
  address: string;
  usdPrice: number;
}

export interface V2Account {
  id: string;
  name: string;
  address: string;
  ethBalance: string;
  tokens: Record<string, V2Token>;
  /** Whether `ethBalance` was read this turn (ensureNetwork). */
  ethRead: BalanceRead;
  /** Whether `tokens` were read this turn; only the active account's tokens are ever read. */
  tokensRead: BalanceRead;
}

export interface V2Contact {
  id: string;
  name: string;
  address: string;
  chainId?: string;
  relations?: string[];
  addedAt: number;
}

/** A tracked transaction's state, from its tracked row and receipt (a reverted one is "failed", never "confirmed"). */
export type V2TxStatus = "pending" | "confirmed" | "failed" | "dropped" | "replaced" | "unknown";

export interface V2Transaction {
  id: string;
  hash: string;
  /** What it was, from the details the app saved when it was sent; null when none were saved (loadTxDetails). */
  type: TxDetails["kind"] | null;
  from: string;
  /** Send: the receiver; swap: your own account; approve: the spender. Unknown without saved details. */
  to?: string;
  amount: string;
  token: string;
  status: V2TxStatus;
  timestamp: number;
}

export interface V2Schedule {
  id: string;
  label?: string | null;
  to: string;
  amount: string;
  token: string;
  cadence: string;
  startLocal?: string;
  status?: string;
  nextRun: number;
  active: boolean;
}

const NO_ACCOUNT: BalanceRead = { status: "error", reason: "account_unavailable" };
const EMPTY_ACCOUNT: V2Account = { id: "none", name: "No account", address: "0x0000000000000000000000000000000000000000", ethBalance: "0", tokens: {}, ethRead: NO_ACCOUNT, tokensRead: NO_ACCOUNT };

/** Intents whose answer or checks use on-chain balances. */
const BALANCE_INTENTS: ReadonlySet<string> = new Set(["check_balance", "view_token_holdings", "view_portfolio", "send_crypto", "swap_tokens", "create_schedule"]);
/** Intents whose answer or review card uses live prices. */
const PRICE_INTENTS: ReadonlySet<string> = new Set(["get_price", "get_market_info", "view_portfolio", "view_token_holdings", "send_crypto", "swap_tokens", "create_schedule"]);

function txStatus(r: Pick<TxRecord, "status" | "receiptStatus">): V2TxStatus {
  switch (r.status) {
    case "pending":
      return "pending";
    case "included":
    case "finalized":
      return r.receiptStatus === 1 ? "confirmed" : r.receiptStatus === 0 ? "failed" : "unknown";
    case "dropped":
    case "replaced":
      return r.status;
    default:
      return "unknown";
  }
}

function toV2Transaction(r: TxRecord): V2Transaction {
  return {
    id: r.txHash,
    hash: r.txHash,
    type: r.details?.kind ?? null,
    from: r.accountAddress,
    ...(r.details ? { to: r.details.recipient } : {}),
    amount: r.details?.amount ?? "",
    token: r.details?.token ?? "",
    status: txStatus(r),
    timestamp: r.createdAt,
  };
}

export class RealData {
  private accounts: V2Account[] = [];
  private active: V2Account = EMPTY_ACCOUNT;
  private contacts: V2Contact[] = [];
  private transactions: V2Transaction[] = [];
  private schedules: V2Schedule[] = [];
  private prices: Record<string, number> = {};
  private paused: boolean | null = null;
  private readonly relations = new Map<string, string[]>();
  private writes: Promise<void>[] = [];
  private candidates: ContactCandidate[] = [];
  private issues: string[] = [];
  private platform: Platform | null = null;
  private ctx: { wallet: string; from: string } | null = null;
  private balancesLoaded = false;
  private pricesLoaded = false;
  private trackedRows: TrackedRow[] = [];
  /** Addresses this account has paid, from the tracked rows' own recipient (no details load needed); failed sends are left out (XI-02). */
  private pastRecipients: string[] = [];
  /** False when the tracked-transaction list couldn't be read this turn: an empty list then means "unknown". */
  private txListRead = false;
  private txDetailsLoaded = false;
  /** This turn's time (ms, monotonic) in refresh() and in ensureNetwork(), for the audit's timingsMs. */
  private loadMs = 0;
  private networkMs = 0;

  /**
   * Loads the local part of the user's data for one turn, before Prompt Guard and the classifier:
   * accounts, the address book, tracked transactions, schedules and the pause state. None of these
   * leave the device. Balances (RPC over Tor) and prices (the sidecar's feed) wait for ensureNetwork(),
   * so a blocked or simple message makes no network reads. Never throws.
   */
  async refresh(platform: Platform, ctx: { wallet: string; from: string }): Promise<void> {
    this.platform = platform;
    this.ctx = ctx;
    this.issues = [];
    this.writes = [];
    this.candidates = [];
    this.paused = null;
    this.prices = {};
    this.balancesLoaded = false;
    this.pricesLoaded = false;
    this.txDetailsLoaded = false;
    this.networkMs = 0;
    const t0 = performance.now();

    const [wallets, contacts, txs, schedules, pauseRes] = await Promise.all([
      this.attempt("Your wallet accounts could not be loaded.", () => platform.wallet.listWallets()),
      platform.contacts
        ? this.attempt("Address book is locked or unavailable.", () => platform.contacts!.list())
        : Promise.resolve(null),
      platform.transactions
        ? this.attempt("Transaction history could not be loaded.", () => platform.transactions!.listTracked(SEPOLIA, ctx.from))
        : Promise.resolve(null),
      platform.schedules ? this.attempt("Schedules could not be loaded.", () => platform.schedules!.list()) : Promise.resolve(null),
      platform.pause ? platform.pause.status().then((s) => s.paused, () => null) : Promise.resolve(null),
    ]);
    this.paused = pauseRes;

    const wallet = (wallets ?? []).find((w) => w.name === ctx.wallet || w.id === ctx.wallet);
    const accounts: V2Account[] = (wallet?.accounts ?? []).map((a, i) => ({
      id: `account-${i + 1}`,
      name: `Account ${i + 1}`,
      address: getAddress(a.address),
      ethBalance: "0",
      tokens: {},
      ethRead: NOT_READ,
      tokensRead: NOT_READ,
    }));
    if (!accounts.some((a) => a.address.toLowerCase() === ctx.from.toLowerCase())) {
      accounts.unshift({ id: "selected", name: "Selected account", address: getAddress(ctx.from), ethBalance: "0", tokens: {}, ethRead: NOT_READ, tokensRead: NOT_READ });
    }
    this.accounts = accounts;
    this.active = accounts.find((a) => a.address.toLowerCase() === ctx.from.toLowerCase()) ?? accounts[0] ?? EMPTY_ACCOUNT;

    this.contacts = (contacts ?? [])
      .filter((c) => c.chainId === SEPOLIA)
      .map((c) => ({
        id: c.id,
        name: c.name,
        address: c.address,
        chainId: c.chainId,
        relations: [...(this.relations.get(c.address.toLowerCase()) ?? [])],
        addedAt: c.createdAt ?? 0,
      }));
    this.txListRead = txs !== null;
    this.trackedRows = (txs ?? []).filter((t) => t.chainId === SEPOLIA);
    this.pastRecipients = (txs ?? []).flatMap((t) => (t.chainId === SEPOLIA && t.recipient && t.status !== "failed" ? [t.recipient] : []));
    // Without the saved details here (one storage read per row): loadTxDetails() adds them when a reply needs them.
    this.transactions = (await buildRecords(this.trackedRows, [], async () => null)).map(toV2Transaction);
    this.schedules = (schedules ?? []).map((s) => ({
      id: s.id,
      label: s.label ?? null,
      to: s.recipient,
      amount: formatEther(BigInt(s.amountWei)),
      token: "ETH",
      cadence: typeof s.recurrence === "string" ? s.recurrence : JSON.stringify(s.recurrence),
      startLocal: s.startLocal,
      status: s.status,
      nextRun: s.nextRunAt ?? 0,
      active: s.status === "active",
    }));
    this.loadMs = performance.now() - t0;
  }

  /**
   * The network part, after Prompt Guard and the classifier, only for an intent that needs it and at
   * most once per turn: prices from the sidecar's feed, ETH balances of the wallet's accounts and token
   * balances of the active one (RPC over Tor). Never throws.
   */
  async ensureNetwork(intent: string): Promise<void> {
    const platform = this.platform;
    if (!platform || !this.ctx) return;
    const wantPrices = PRICE_INTENTS.has(intent) && !this.pricesLoaded;
    const wantBalances = BALANCE_INTENTS.has(intent) && !this.balancesLoaded;
    if (!wantPrices && !wantBalances) return;
    this.pricesLoaded ||= wantPrices;
    this.balancesLoaded ||= wantBalances;
    const t0 = performance.now();
    // The three reads don't depend on each other, so they run together; each is still made once per turn.
    // Problems are recorded afterwards in a fixed order (prices, each account, tokens), not as reads finish.
    const rpc = createPlatformRpcClient(platform.rpc);
    const erc20 = TOKEN_LISTS[SEPOLIA] ?? [];
    const read = <T>(f: () => Promise<T>): Promise<T | null> => f().catch(() => null);
    const [prices, eths, balances] = await Promise.all([
      wantPrices
        ? read(async () => {
            const r = await platform.prices.get();
            const out: Record<string, number> = {};
            for (const p of r.prices) if (p.usd !== null && !p.stale) out[p.symbol.toUpperCase()] = Number(p.usd);
            if (out.ETH !== undefined) out.WETH ??= out.ETH;
            return out;
          })
        : null,
      wantBalances ? Promise.all(this.accounts.map((a) => read(() => getEthBalance(rpc, a.address)))) : null,
      wantBalances ? read(() => getTokenBalances({ rpc, chain: getChain(SEPOLIA) }, this.active.address, erc20.map((t) => t.address))) : null,
    ]);
    if (wantPrices) {
      if (prices === null) this.issues.push("Prices could not be loaded.");
      this.prices = prices ?? {};
    }
    if (wantBalances && eths) {
      this.accounts.forEach((a, i) => {
        const eth = eths[i] ?? null;
        if (eth === null) this.issues.push(`The balance of ${a.name} could not be read.`);
        a.ethBalance = eth === null ? "0" : formatEther(eth);
        a.ethRead = eth === null ? RPC_FAILED : READ_OK;
      });
      if (balances === null) this.issues.push("Token balances could not be read.");
      this.active.tokensRead = balances ? READ_OK : RPC_FAILED;
      if (balances) {
        for (const t of erc20) {
          const raw = balances.get(t.address) ?? balances.get(t.address.toLowerCase()) ?? null;
          if (raw === null) continue;
          this.active.tokens[t.symbol.toUpperCase()] = {
            symbol: t.symbol.toUpperCase(),
            name: t.name,
            balance: formatUnits(raw, t.decimals),
            decimals: t.decimals,
            address: t.address,
            usdPrice: 0,
          };
        }
      }
    }
    for (const t of Object.values(this.active.tokens)) t.usdPrice = this.prices[t.symbol] ?? 0;
    this.networkMs += performance.now() - t0;
  }

  /** This turn's time in refresh() and ensureNetwork(), rounded (ms). ensureNetwork is 0 when it made no reads. */
  timings(): { dataLoad: number; network: number } {
    return { dataLoad: Math.round(this.loadMs), network: Math.round(this.networkMs) };
  }

  private async attempt<T>(problem: string, f: () => Promise<T>): Promise<T | null> {
    try {
      return await f();
    } catch {
      this.issues.push(problem);
      return null;
    }
  }

  getActiveAccount(): V2Account {
    return this.active;
  }

  getAccountByAddress(addr: string): V2Account | undefined {
    return this.accounts.find((a) => a.address.toLowerCase() === addr.toLowerCase());
  }

  getAllAccounts(): V2Account[] {
    return this.accounts;
  }

  getContacts(): V2Contact[] {
    return this.contacts;
  }

  findContactByName(name: string): V2Contact | undefined {
    const q = name.trim().toLowerCase();
    return this.contacts.find((c) => c.name.toLowerCase() === q || (c.relations ?? []).some((r) => r.toLowerCase() === q));
  }

  findContactByAddress(address: string): V2Contact | undefined {
    const q = address.trim().toLowerCase();
    return this.contacts.find((c) => c.address.toLowerCase() === q);
  }

  /**
   * A contact from chat, for the approval card (goal contact-approval, PR #51): nothing is written here.
   * The app agent turns each candidate into a pending card, and only the card's Save writes it, through
   * saveContact and every rule again. The same name with another address is refused; an existing contact
   * with this address is "already saved". Returns the contact as it would be saved.
   */
  addContact(name: string, address: string, relation?: string): V2Contact & { alreadySaved: boolean } {
    const cleanName = name.trim();
    const cleanAddress = address.trim();
    const rel = relation?.trim().toLowerCase();
    if (rel) {
      const key = cleanAddress.toLowerCase();
      const list = this.relations.get(key) ?? [];
      if (!list.includes(rel)) this.relations.set(key, [...list, rel]);
    }
    const existing = this.contacts.find((c) => c.name.toLowerCase() === cleanName.toLowerCase());
    if (existing) {
      if (existing.address.toLowerCase() !== cleanAddress.toLowerCase()) {
        this.issues.push(`${existing.name} is already saved with another address; it was not changed.`);
      } else if (rel && !(existing.relations ?? []).includes(rel)) {
        existing.relations = [...(existing.relations ?? []), rel];
      }
      return { ...existing, alreadySaved: true };
    }
    if (!this.candidates.some((c) => c.name.toLowerCase() === cleanName.toLowerCase())) {
      this.candidates.push({ name: cleanName, address: getAddress(cleanAddress) });
    }
    return { id: "pending", name: cleanName, address: cleanAddress, chainId: SEPOLIA, relations: rel ? [rel] : [], addedAt: Date.now(), alreadySaved: false };
  }

  /** Queues verified contact-approval candidates produced by PR #51's checkContacts. */
  queueCandidates(candidates: readonly ContactCandidate[]): void {
    for (const c of candidates) {
      if (!this.candidates.some((x) => x.address.toLowerCase() === c.address.toLowerCase() && x.name.toLowerCase() === c.name.toLowerCase())) {
        this.candidates.push(c);
      }
    }
  }

  /** The contacts this turn wants saved, for approval cards; taking them clears the list. */
  takeCandidates(): ContactCandidate[] {
    const out = this.candidates;
    this.candidates = [];
    return out;
  }

  /** Newest first. Without loadTxDetails(), `type` is null and `to` / `amount` / `token` are empty. */
  getTransactions(): V2Transaction[] {
    return this.transactions;
  }

  /** Addresses this account has paid (tracked sends with a recorded recipient), oldest duplicates included. */
  getPastRecipients(): string[] {
    return this.pastRecipients;
  }

  /** Whether the tracked-transaction list was read this turn (false: the list is unknown, not empty). */
  transactionsRead(): boolean {
    return this.txListRead;
  }

  /**
   * Adds the details the app saved for each tracked transaction (amount, token, recipient, kind:
   * portfolio/records.ts, the same rows the History screen shows), once per turn and only when a reply
   * needs them. A row without saved details keeps `type` null and no `to`.
   */
  async loadTxDetails(): Promise<void> {
    const storage = this.platform?.storage;
    if (this.txDetailsLoaded || !storage) return;
    this.txDetailsLoaded = true;
    this.transactions = (await buildRecords(this.trackedRows, [], (key) => storage.get<unknown>(key))).map(toV2Transaction);
  }

  getSchedules(): V2Schedule[] {
    return this.schedules;
  }

  getPrices(): Record<string, number> {
    return this.prices;
  }

  isPaused(): boolean | null {
    return this.paused;
  }

  resetRelations(): void {
    this.relations.clear();
  }

  addIssue(problem: string): void {
    this.issues.push(problem);
  }

  /** Waits for this turn's writes. Returns what failed or was unavailable this turn (for skippedChecks). */
  async flush(): Promise<string[]> {
    await Promise.all(this.writes);
    this.writes = [];
    return [...new Set(this.issues)];
  }
}

/** Fallback shared instance; each PawsHarnessV2 creates its own isolated RealData instance. */
export const realData = new RealData();
