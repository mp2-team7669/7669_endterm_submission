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
}

export interface V2Contact {
  id: string;
  name: string;
  address: string;
  chainId?: string;
  relations?: string[];
  addedAt: number;
}

export interface V2Transaction {
  id: string;
  hash: string;
  type: "send" | "swap";
  from: string;
  to?: string;
  amount: string;
  token: string;
  status: "confirmed" | "pending" | "failed";
  timestamp: number;
}

export interface V2Schedule {
  id: string;
  to: string;
  amount: string;
  token: string;
  cadence: string;
  nextRun: number;
  active: boolean;
}

const EMPTY_ACCOUNT: V2Account = { id: "none", name: "No account", address: "0x0000000000000000000000000000000000000000", ethBalance: "0", tokens: {} };

/** Intents whose answer or checks use on-chain balances. */
const BALANCE_INTENTS: ReadonlySet<string> = new Set(["check_balance", "view_token_holdings", "view_portfolio", "send_crypto", "swap_tokens", "create_schedule"]);
/** Intents whose answer or review card uses live prices. */
const PRICE_INTENTS: ReadonlySet<string> = new Set(["get_price", "get_market_info", "view_portfolio", "view_token_holdings", "send_crypto", "swap_tokens", "create_schedule"]);

const txStatus = (s: string): V2Transaction["status"] => (s === "pending" ? "pending" : s === "dropped" || s === "failed" ? "failed" : "confirmed");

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
    }));
    if (!accounts.some((a) => a.address.toLowerCase() === ctx.from.toLowerCase())) {
      accounts.unshift({ id: "selected", name: "Selected account", address: getAddress(ctx.from), ethBalance: "0", tokens: {} });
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
    this.transactions = (txs ?? []).map((t) => ({
      id: t.txHash,
      hash: t.txHash,
      type: "send" as const,
      from: t.accountAddress,
      amount: "",
      token: "ETH",
      status: txStatus(t.status),
      timestamp: t.createdAt ?? 0,
    }));
    this.schedules = (schedules ?? []).map((s) => ({
      id: s.id,
      to: s.recipient,
      amount: formatEther(BigInt(s.amountWei)),
      token: "ETH",
      cadence: typeof s.recurrence === "string" ? s.recurrence : JSON.stringify(s.recurrence),
      nextRun: s.nextRunAt ?? 0,
      active: s.status === "active",
    }));
  }

  /**
   * The network part, after Prompt Guard and the classifier, only for an intent that needs it and at
   * most once per turn: prices from the sidecar's feed, ETH balances of the wallet's accounts and token
   * balances of the active one (RPC over Tor). Never throws.
   */
  async ensureNetwork(intent: string): Promise<void> {
    const platform = this.platform;
    if (!platform || !this.ctx) return;
    if (PRICE_INTENTS.has(intent) && !this.pricesLoaded) {
      this.pricesLoaded = true;
      const prices = await this.attempt("Prices could not be loaded.", async () => {
        const r = await platform.prices.get();
        const out: Record<string, number> = {};
        for (const p of r.prices) if (p.usd !== null && !p.stale) out[p.symbol.toUpperCase()] = Number(p.usd);
        if (out.ETH !== undefined) out.WETH ??= out.ETH;
        return out;
      });
      this.prices = prices ?? {};
      for (const t of Object.values(this.active.tokens)) t.usdPrice = this.prices[t.symbol] ?? 0;
    }
    if (BALANCE_INTENTS.has(intent) && !this.balancesLoaded) {
      this.balancesLoaded = true;
      const rpc = createPlatformRpcClient(platform.rpc);
      await Promise.all(
        this.accounts.map(async (a) => {
          const eth = await this.attempt(`The balance of ${a.name} could not be read.`, () => getEthBalance(rpc, a.address));
          a.ethBalance = eth === null ? "0" : formatEther(eth);
        }),
      );
      const erc20 = TOKEN_LISTS[SEPOLIA] ?? [];
      const balances = await this.attempt("Token balances could not be read.", () =>
        getTokenBalances({ rpc, chain: getChain(SEPOLIA) }, this.active.address, erc20.map((t) => t.address)),
      );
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
            usdPrice: this.prices[t.symbol.toUpperCase()] ?? 0,
          };
        }
      }
    }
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

  getTransactions(): V2Transaction[] {
    return this.transactions;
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
