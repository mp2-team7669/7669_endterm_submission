/**
 * `pnpm harness start`: the app's flow in one terminal session, on the app's own sidecar.
 *
 *   0. Local data: the device password opens the app's encrypted storage (SQLCipher, the app's own
 *      Rust code via storage.ts), or sets it the first time. Every signed transaction is saved there
 *      before broadcast, and nothing is signed while it is locked.
 *   1. Onboarding or unlock: create a wallet (name -> PIN twice -> warning -> the 12 words on a
 *      cleared screen -> check 3 of them, or skip), import one (anti-scam checks -> phrase or key,
 *      typed hidden -> PIN twice), or open an existing one with its PIN; then pick an account.
 *   2. Accounts: list, add, rename, switch; wallets: list, switch, create, import, lock.
 *   3. Manual actions (the Send / Swap / Quote screens) and read-only lookups.
 *   4. Anything that is not a /command goes to the agent pipeline; a draft ends at the review card
 *      and your PIN signs it.
 *
 * Security rules this file keeps (tests/unit/harnessSession.test.ts, tests/adversarial/harnessCliLeak.test.ts):
 *   - secrets (PIN, phrase, private key) are read only at hidden prompts on a real terminal; never
 *     from an argument, a /command's text, the environment, or a pipe;
 *   - hidden answers never enter readline history; a /command or chat line that looks like a secret
 *     is dropped from history and never echoed back;
 *   - the recovery phrase is shown only after the PIN again and a typed "show", on the alternate
 *     screen (no scrollback), cleared on Enter, Ctrl-C or exit;
 *   - every value from outside (model text, labels, sidecar errors) is printed through clean();
 *   - the agent can never reach these commands: its output is only printed, and only a line you
 *     type starting with "/" is a command. Only fixed sidecar methods are called; there is no
 *     "raw call" command.
 */
import { randomInt } from "node:crypto";
import { scrubSecrets } from "../../src/pipeline/intent";
import { fallbackNote, type HarnessResponse, type LlmStatus } from "../../src/schemas/harness";
import { approveWithPin, Declined, pickAccount, readOnlyHistory } from "./actions";
import { ablation, type Args } from "./args";
import { manualSend, manualSwap, printQuote, signDraft, swapRequest, transactionStatus } from "./manual";
import { signPaymentLink } from "./paymentLink";
import { findGiftSecret, GIFT_TEXT } from "../../src/pipeline/harness/gifts";
import { runGiftRequest } from "./giftChat";
import { settleOnExit, sidecarPlatform } from "./platform";
import { clean, printResponse, printTable } from "./render";
import { makeAgent, newSidecar, printSwitches, printWarm, type AgentSetup } from "./setup";
import { nodeAssetSource } from "../../src/pipeline/intent";
import { localExtractor } from "../../src/pipeline/prefs/extractor";
import { PreferenceProvider, type PrefEvent } from "../../src/pipeline/prefs/provider";
import { CHAINS } from "../../src/chain/config";
import type { Sidecar } from "./sidecar";
import { openLocalData, type LocalData, type TxHistory } from "./storage";
import { handleTokensCommand, runTokenRequest } from "./tokens";
import { addOff, checkModels, modelState, printModels, pullSecurityModel, runConfig } from "./models";
import { Terminal } from "./terminal";
import { captureVoice } from "./voice";
import { voiceCheckRows, type Highlights } from "./voiceReview";
import { voiceConfig } from "../../src/speech/config";
import { MODELS_DIR } from "../paws/context";

const WALLET_NAME = /^[A-Za-z0-9_.-]{1,64}$/;
const PIN = /^[0-9]{4}$/;
const LABEL = /^[\p{L}\p{N} _.'-]{1,32}$/u;
const MAX_TRIES = 3;

/** Mirrors frontend/src/features/onboarding/steps/import/antiScam.ts. */
export const ANTI_SCAM_CHECKS = ["These words are mine. Nobody sent them to me.", "I'm only typing them here, on my own computer.", "I know PAWS will never ask for them."];

interface Account {
  index: number;
  name: string;
  address: string;
}
interface WalletView {
  name: string;
  kind: "mnemonic" | "privateKey";
  accounts: Account[];
  agent?: string | null;
}

/** True when a line holds something that looks like a recovery phrase, private key, xprv or keystore. */
export function looksSecret(line: string): boolean {
  try {
    return scrubSecrets(line).found.length > 0;
  } catch {
    return true; // when unsure, treat it as a secret (it is only dropped from history)
  }
}

/** `count` distinct 1-based positions out of `of`, sorted (the "quick check" of the phrase). */
export function pickPositions(count: number, of: number): number[] {
  const all = Array.from({ length: of }, (_, i) => i + 1);
  for (let i = all.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [all[i], all[j]] = [all[j]!, all[i]!];
  }
  return all.slice(0, count).sort((a, b) => a - b);
}

/** Numbered words, four per row, for the phrase screen. */
export function phraseLines(words: string[]): string[] {
  const rows: string[] = [];
  for (let i = 0; i < words.length; i += 4) rows.push(words.slice(i, i + 4).map((w, k) => `${String(i + k + 1).padStart(2)}. ${w.padEnd(10)}`).join("  "));
  return rows;
}

/** Prints a line; returns null (for "nothing was opened"). */
const say = (line: string): null => (console.log(line), null);
const errText = (e: unknown) => clean(e instanceof Error ? e.message : String(e));
const isLocked = (e: unknown) => /is locked/i.test(e instanceof Error ? e.message : String(e));

const WALLET_COMMANDS = new Set([
  "/accounts", "/account", "/use", "/receive", "/wallets", "/switch", "/create", "/import",
  "/lock", "/backup", "/balance", "/send", "/swap", "/history",
]);

const HELP = `Commands (anything else is a message to the PAWS agent)
  Accounts   /accounts  /account add [label]  /account rename <n> <label>  /use <n|0x..>  /receive
  Wallets    /wallets  /switch [wallet]  /create  /import  /lock  /backup (show the recovery phrase)
  Manual     /balance  /send <0x..> <amount ETH>  /swap <amount> <FROM> <TO> [slippage bps]
             /quote <amount> <FROM> <TO>  /tx <hash>
  Agent      /voice (speak in English or Spanish: local Whisper Base; you review it before it is sent)
             /audit (stage details on/off)  /new (fresh conversation)  /budget
  Settings   /prefs (saved from chat: currency, default network, default account)  /prefs undo
  Tokens     /tokens [list | add <0x...> [sym] [dec] | remove <0x...|SYM> | muted | ignore <0x...>]
  History    /history (this account's transactions, from your encrypted local data)
  App        /pause on|off (emergency stop)  /status  /models (local security models: show, download)  /help  /quit
PINs, phrases and keys are only ever typed at hidden prompts, never on a command line.
No contacts in the terminal version: send to a 0x address.`;

export class Session {
  private wallet: WalletView | null = null;
  private from = "";
  private audit: boolean;
  private conversation = `session-${Date.now()}`;
  private warmed = false;
  private agentSetup: AgentSetup | null = null;
  /** The confirmed voice transcript of the request in progress (kept across clarify turns), for VOICE CHECK. */
  private voice: Highlights | null = null;
  /** Preferences from chat: only with encrypted local data (not with --no-storage). */
  private readonly prefs: PreferenceProvider | null;
  private readonly prefEvents: PrefEvent[] = [];

  constructor(
    private readonly args: Args,
    private readonly sc: Sidecar,
    private readonly term: Terminal,
    private readonly history: TxHistory,
  ) {
    this.audit = args.b.has("--audit");
    this.prefs = history.preferences
      ? new PreferenceProvider({
          extractor: localExtractor(nodeAssetSource()),
          store: history.preferences,
          wallets: () => sidecarPlatform(sc, {}, history.wallet).wallet.listWallets(),
        })
      : null;
    this.prefs?.onChange((e) => this.prefEvents.push(e));
  }

  private get walletCore() {
    if (!this.history.wallet) throw new Error("Wallet management needs unlocked local data.");
    return this.history.wallet;
  }

  /** A new conversation: a pending request and any unanswered preference question are dropped. */
  private newConversation(): void {
    this.conversation = `session-${Date.now()}`;
    this.prefs?.reset();
    this.voice = null;
  }

  // ---- onboarding and unlock ------------------------------------------------------------------

  /** The sidecar's last OpenRouter fallback, if any (none under --fake-llm, or when the sidecar can't say). */
  private async llmFallback(): Promise<LlmStatus["fallback"]> {
    if (this.args.b.has("--fake-llm")) return undefined;
    return (await this.sc.call<LlmStatus>("llm.status").catch(() => null))?.fallback;
  }

  private async askName(): Promise<string | null> {
    const existing = new Set((await this.walletCore.call<{ name: string }[]>("wallet.list")).map((w) => w.name));
    for (let i = 0; i < MAX_TRIES; i++) {
      const name = (await this.term.ask("Wallet name (letters, digits, - _ .): "))?.trim();
      if (!name) return null;
      if (looksSecret(name)) {
        this.term.dropFromHistory(name);
        console.log("That looks like a recovery phrase or key. Never type it at a visible prompt. Pick a name.");
      } else if (!WALLET_NAME.test(name)) console.log("Use 1-64 letters, digits, '-', '_' or '.' (no spaces).");
      else if (existing.has(name)) console.log(`A wallet named '${name}' already exists.`);
      else return name;
    }
    return null;
  }

  /** A new 4-digit PIN, typed twice (hidden). */
  private async newPin(): Promise<string | null> {
    for (let i = 0; i < MAX_TRIES; i++) {
      const pin = await this.term.askHidden("New 4-digit PIN (Enter to cancel): ");
      if (!pin) return null;
      if (!PIN.test(pin)) {
        console.log("The PIN is exactly 4 digits.");
        continue;
      }
      if ((await this.term.askHidden("Repeat the PIN: ")) === pin) return pin;
      console.log("The PINs don't match.");
    }
    return null;
  }

  /** Create: name -> PIN -> warning -> phrase (cleared screen) -> check 3 words or skip. */
  async create(): Promise<WalletView | null> {
    console.log("\n=== Create wallet ===");
    const name = await this.askName();
    if (!name) return null;
    let pin = await this.newPin();
    if (!pin) return null;
    const w = await this.walletCore.call<WalletView>("wallet.create", { name, passphrase: pin });
    console.log(`Wallet '${name}' created and locked with your PIN.`);
    console.log("\nNext: your 12-word recovery phrase. It is the only way back into this wallet, if this computer is lost.");
    console.log("  - Write it on paper. No screenshots, no photos, no copying into chats or notes.");
    console.log("  - Anyone with these words owns the wallet. PAWS will never ask for them.");
    console.log("  - Make sure nobody can see your screen and nothing is recording it.");
    if (await this.term.confirm("Show the 12 words now?")) {
      let words: string[] | null = (await this.walletCore.call<{ value: string }>("wallet.showPhrase", { name, passphrase: pin })).value.trim().split(/\s+/);
      pin = null;
      try {
        await this.term.showSecret([`Recovery phrase for '${name}'. Write the words down in order:`, "", ...phraseLines(words)]);
        await this.verifyWords(words);
      } finally {
        words = null;
      }
    } else console.log("Skipped. Back it up later with /backup, before you put real money in.");
    return w;
  }

  private async verifyWords(words: string[]): Promise<void> {
    const positions = pickPositions(3, words.length);
    console.log(`\nQuick check: type words ${positions.join(", ")} (hidden). Enter on the first one skips.`);
    for (let attempt = 1; attempt <= MAX_TRIES; attempt++) {
      let ok = true;
      for (const [k, p] of positions.entries()) {
        const typed = await this.term.askHidden(`Word #${p}: `);
        if (!typed && k === 0) return void console.log("Skipped. Check it later with /backup.");
        if ((typed ?? "").trim().toLowerCase() !== words[p - 1]) ok = false;
      }
      if (ok) return void console.log("That matches. Your backup is good.");
      console.log(attempt < MAX_TRIES ? "That doesn't match. Check your paper and try again." : "Still doesn't match. Check your backup later with /backup.");
    }
  }

  /** Import: name -> anti-scam checks -> phrase or key (hidden) -> PIN twice. */
  async import(): Promise<WalletView | null> {
    console.log("\n=== Import wallet ===");
    const name = await this.askName();
    if (!name) return null;
    const method = (await this.term.ask("Import from 1) recovery phrase  2) private key  [1/2]: "))?.trim();
    const kind = method === "2" ? "privateKey" : method === "1" ? "mnemonic" : null;
    if (!kind) return null;
    console.log("\nBefore you type it:");
    for (const check of ANTI_SCAM_CHECKS) if (!(await this.term.confirm(`  ${check}`))) return say("If anyone asked you for these words, stop. It's a scam.");
    let secret: string | null = await this.term.askHidden(kind === "mnemonic" ? "Recovery phrase, words separated by spaces (hidden): " : "Private key, 64 hex characters (hidden): ");
    if (!secret) return null;
    try {
      if (kind === "mnemonic" && ![12, 15, 18, 21, 24].includes(secret.trim().split(/\s+/).length)) return say("A recovery phrase is 12 or 24 words.");
      if (kind === "privateKey" && !/^(0x)?[0-9a-fA-F]{64}$/.test(secret.trim())) return say("A private key is 64 hex characters (0x optional).");
      const pin = await this.newPin();
      if (!pin) return null;
      console.log("Setting things up…");
      const w = await this.walletCore.call<WalletView>("wallet.import", { name, passphrase: pin, [kind]: secret.trim() });
      console.log(`Wallet '${name}' imported and locked with your PIN.`);
      return w;
    } finally {
      secret = null;
    }
  }

  /** Opens an existing wallet with its PIN (3 tries). */
  async unlock(name: string): Promise<WalletView | null> {
    try {
      await approveWithPin(this.walletCore, this.term, name, `open '${name}'`);
    } catch (e) {
      if (e instanceof Declined) return say(clean(e.message));
      throw e;
    }
    return this.walletCore.call<WalletView>("wallet.accounts", { name });
  }

  /** Welcome / welcome back: until a wallet is open (or the user quits). */
  async chooseWallet(preselect?: string): Promise<boolean> {
    if (preselect) {
      const w = await this.unlock(preselect);
      if (w) return this.open(w, this.args.v.get("--account"));
    }
    for (;;) {
      const list = await this.walletCore.call<{ name: string; unlocked: boolean }[]>("wallet.list");
      let w: WalletView | null = null;
      if (!list.length) {
        console.log("\nWelcome to PAWS. There is no wallet on this computer yet.");
        const c = (await this.term.ask("  1) Create a new wallet\n  2) Import a wallet\n  q) Quit\n> "))?.trim();
        if (c === null || c === undefined || c === "q") return false;
        w = c === "1" ? await this.create() : c === "2" ? await this.import() : null;
      } else {
        console.log("\nWelcome back. Wallets on this computer:");
        list.forEach((x, i) => console.log(`  ${i + 1}) ${clean(x.name)}`));
        const c = (await this.term.ask("Pick a number, c) create, i) import, q) quit\n> "))?.trim();
        if (c === null || c === undefined || c === "q") return false;
        if (c === "c") w = await this.create();
        else if (c === "i") w = await this.import();
        else {
          const picked = list[Number(c) - 1];
          if (picked) w = await this.unlock(picked.name);
        }
      }
      if (w) return this.open(w);
    }
  }

  private async open(w: WalletView, account?: string): Promise<boolean> {
    const previous = this.wallet?.name;
    this.wallet = w;
    this.from = account ? await pickAccount(this.walletCore, w.name, account) : await this.pickAccountInteractive(w);
    if (previous && previous !== w.name) await this.walletCore.call("wallet.lock", { name: previous }).catch(() => {});
    this.newConversation(); // a pending request never carries over to another wallet
    console.log(`\nWallet '${clean(w.name)}' is open on ${this.accountLabel()}. Type a message for the agent, or /help.`);
    return true;
  }

  private async pickAccountInteractive(w: WalletView): Promise<string> {
    if (w.accounts.length <= 1 && !w.agent) return w.accounts[0]!.address;
    this.printAccounts(w);
    const c = (await this.term.ask(w.agent ? "Account number or agent (Enter for 1): " : "Account number (Enter for 1): "))?.trim();
    if (c?.toLowerCase() === "agent" && w.agent) return w.agent;
    return (w.accounts[Number(c || "1") - 1] ?? w.accounts[0]!).address;
  }

  private accountLabel(): string {
    if (this.wallet?.agent === this.from) return "Agent Account (" + this.from + ")";
    const a = this.wallet?.accounts.find((x) => x.address === this.from);
    return a ? `${clean(a.name)} (${a.address})` : this.from;
  }

  private printAccounts(w: WalletView): void {
    if (w.agent) console.log("Agent Account (select with /use agent): " + w.agent);
    printTable(`ACCOUNTS in '${w.name}'`, w.accounts.map((a): [string, string] => [`${a.address === this.from ? "*" : " "} ${a.index + 1}. ${a.name}`, a.address]));
  }

  /** Runs `fn`; if the sidecar locked the wallet after 10 idle minutes, asks for the PIN once and retries. */
  private async unlocked<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (!isLocked(e) || !this.wallet) throw e;
      console.log("The wallet locked itself after 10 minutes without use.");
      await approveWithPin(this.walletCore, this.term, this.wallet.name, `unlock '${this.wallet.name}'`);
      return fn();
    }
  }

  private async refresh(): Promise<WalletView> {
    this.wallet = await this.unlocked(() => this.walletCore.call<WalletView>("wallet.accounts", { name: this.wallet!.name }));
    return this.wallet;
  }

  // ---- the command loop -----------------------------------------------------------------------

  async loop(): Promise<void> {
    for (;;) {
      const label = this.wallet?.accounts.find((account) => account.address === this.from)?.name ?? "?";
      const prompt = this.wallet ? `\n${clean(this.wallet.name)}/${clean(label)}> ` : "\nPAWS (read-only)> ";
      const line = await this.term.ask(prompt, { history: true });
      if (line === null) return;
      const text = line.trim();
      if (!text) continue;
      try {
        if (this.giftSecret(line, text)) continue;
        if (text.startsWith("/")) {
          if (looksSecret(text)) {
            this.term.dropFromHistory(line);
            console.log("That line looks like it holds a recovery phrase or key. It was not run and was dropped from history. Secrets are only typed at hidden prompts.");
            continue;
          }
          if ((await this.command(text)) === "quit") return;
        } else await this.message(line, text);
      } catch (e) {
        if (e instanceof Declined) console.log(`Cancelled: ${clean(e.message)}`);
        else console.log(`error: ${errText(e)}`);
      }
    }
  }

  private async command(text: string): Promise<"quit" | void> {
    const [cmd, ...rest] = text.split(/\s+/);
    const a = rest;
    if (!this.wallet && WALLET_COMMANDS.has(cmd ?? "")) {
      throw new Error("This command needs an open wallet. Restart without --no-storage.");
    }
    const w = this.wallet!;
    switch (cmd) {
      case "/quit":
      case "/exit":
        return "quit";
      case "/help":
        return void console.log(HELP);
      // accounts
      case "/accounts":
        return this.printAccounts(await this.refresh());
      case "/account": {
        if (a[0] === "add") {
          const label = a.slice(1).join(" ").trim();
          if (label && !LABEL.test(label)) return void console.log("A label is 1-32 letters, digits, spaces, '.', '-', '_' or '.");
          if (w.kind === "privateKey") return void console.log("This wallet was imported from a private key, so it has exactly one account.");
          this.wallet = await this.unlocked(() => this.walletCore.call<WalletView>("wallet.addAccount", { name: w.name, ...(label ? { label } : {}) }));
          const added = this.wallet.accounts[this.wallet.accounts.length - 1]!;
          console.log(`Added ${clean(added.name)}: ${added.address}`);
          if (await this.term.confirm("Switch to it?")) this.from = added.address;
          return;
        }
        if (a[0] === "rename") {
          const n = Number(a[1]);
          const label = a.slice(2).join(" ").trim();
          if (!Number.isInteger(n) || n < 1 || !LABEL.test(label)) return void console.log("/account rename <number> <label>  (label: 1-32 letters, digits, spaces)");
          this.wallet = await this.unlocked(() => this.walletCore.call<WalletView>("wallet.renameAccount", { name: w.name, index: n - 1, label }));
          return this.printAccounts(this.wallet);
        }
        return void console.log("/account add [label]   /account rename <number> <label>");
      }
      case "/use": {
        if (!a[0]) return void console.log("/use <account number | agent | 0x address>");
        this.from = await this.unlocked(() => pickAccount(this.walletCore, w.name, a[0]));
        this.newConversation();
        return void console.log(`Now on ${this.accountLabel()}. (New conversation.)`);
      }
      case "/receive":
        return void console.log(`Your address (Sepolia): ${this.from}\nOnly send Sepolia test ETH and tokens here.`);
      // wallets
      case "/wallets": {
        const list = await this.walletCore.call<{ name: string; unlocked: boolean }[]>("wallet.list");
        return printTable("WALLETS", list.map((x): [string, string] => [`${x.name === w.name ? "*" : " "} ${x.name}`, x.unlocked ? "open" : "locked"]));
      }
      case "/switch": {
        const target = a[0] ?? (await this.term.ask("Wallet name: "))?.trim();
        if (!target) return;
        if (!WALLET_NAME.test(target)) return void console.log("No such wallet.");
        const opened = await this.unlock(target);
        if (opened) await this.open(opened);
        return;
      }
      case "/create":
      case "/import": {
        const made = cmd === "/create" ? await this.create() : await this.import();
        if (made) await this.open(made);
        return;
      }
      case "/lock": {
        this.prefs?.reset();
        await this.walletCore.call("wallet.lock", { name: w.name });
        console.log(`'${clean(w.name)}' is locked.`);
        this.wallet = null;
        if (!(await this.chooseWallet())) return "quit";
        return;
      }
      case "/backup":
        return this.backup();
      // manual actions
      case "/balance": {
        const rows = await this.sc.call<{ symbol: string; balance: string | null; error?: string }[]>("balances", { address: this.from });
        return printTable(`BALANCES ${this.from}`, rows.map((r): [string, string] => [r.symbol, r.balance ?? `unavailable (${r.error ?? "error"})`]));
      }
      case "/send": {
        if (a.length !== 2) return void console.log("/send <0x address> <amount in ETH>");
        await this.unlocked(() => manualSend(this.sc, this.term, w.name, this.from, a[0]!, a[1]!, !this.args.b.has("--no-wait"), this.history));
        return;
      }
      case "/swap": {
        if (a.length < 3 || a.length > 4) return void console.log("/swap <amount> <FROM> <TO> [slippage bps]   e.g. /swap 0.001 ETH USDC");
        const req = swapRequest(a[1]!, a[2]!, a[0]!, a[3] ? Number(a[3]) : 50);
        await this.unlocked(() => manualSwap(this.sc, this.term, w.name, this.from, req, this.history));
        return;
      }
      case "/quote": {
        if (a.length !== 3) return void console.log("/quote <amount> <FROM> <TO>");
        return printQuote(this.sc, swapRequest(a[1]!, a[2]!, a[0]!));
      }
      case "/tx": {
        if (!/^0x[0-9a-fA-F]{64}$/.test(a[0] ?? "")) return void console.log("/tx <0x transaction hash>");
        return void console.log(clean(JSON.stringify(await transactionStatus(this.sc, a[0]!), null, 2)));
      }
      // agent
      case "/voice": {
        // Speech in, text out: the confirmed English (as heard, or the checked translation of the Spanish
        // the user reviewed) takes the typed-message path below. VOICE CHECK compares the card with the original.
        const said = await captureVoice(this.term, voiceConfig(MODELS_DIR));
        if (!said) return;
        this.voice = said.review;
        return void (await this.message(said.send, said.send));
      }
      case "/audit":
        return void console.log(`audit ${(this.audit = !this.audit) ? "on" : "off"}`);
      case "/new":
        this.newConversation();
        return void console.log("New conversation.");
      case "/prefs":
        return this.prefsCommand(a[0]);
      case "/budget": {
        const b = this.agentSetup?.budget;
        return void console.log(b ? `${b.used()} of ${b.max} LLM calls used` : this.args.b.has("--fake-llm") ? "offline stand-in: no budget" : "no LLM calls yet");
      }
      // app
      case "/pause": {
        if (a[0] !== "on" && a[0] !== "off") return void console.log("/pause on|off");
        const r = await this.sc.call<{ paused: boolean }>("setPaused", { paused: a[0] === "on" });
        return void console.log(`emergency stop ${r.paused ? "ON: nothing can be prepared or signed" : "off"}`);
      }
      case "/status": {
        const s = await this.sc.call<Record<string, unknown>>("status");
        const cfg = await sidecarPlatform(this.sc, ablation(this.args).overrides).security.config();
        const m = modelState(cfg);
        const b = this.agentSetup?.budget;
        const fallback = await this.llmFallback();
        printTable("STATUS", [
          ["Network", `${String(s.chainId)} (${String(s.mode)}) ${String(s.rpcUrl)}`],
          ["Emergency stop", s.paused ? "ON" : "off"],
          ["Wallet", this.wallet ? `${this.wallet.name}, ${this.accountLabel()}` : "none"],
          ["Local data", this.args.b.has("--no-storage") ? "off (read-only)" : "encrypted (SQLCipher), open"],
          ["Prompt Guard model", m.guard.installed ? "installed" : "MISSING: its stages fail open (/models)"],
          ["Alignment judge", m.judge.installed ? `installed (${cfg.alignmentCheck.model})` : "MISSING: the stage fails open (/models)"],
          ["LLM", this.args.b.has("--fake-llm") ? "offline stand-in (--fake-llm)" : `NEAR AI over Tor${b ? `, ${b.used()}/${b.max} calls used` : ""}`],
          ...(fallback ? [["Last fallback", `${new Date(fallback.at).toLocaleTimeString()}: ${fallbackNote(fallback)}`] satisfies [string, string]] : []),
        ]);
        return printSwitches(cfg, ablation(this.args).flagged);
      }
      case "/models":
        return this.models();
      case "/tokens":
        if (!this.history.wallet) throw new Error("Followed tokens require encrypted local data (restart without --no-storage).");
        return handleTokensCommand(this.history.wallet, a[0], a.slice(1));
      case "/history":
        return this.printHistory();
      default:
        return void console.log("Unknown command. /help lists them.");
    }
  }

  /** Show the recovery phrase (or the key of an imported-key wallet): PIN again, a typed "show", a cleared screen. */
  private async backup(): Promise<void> {
    const w = this.wallet!;
    const what = w.kind === "privateKey" ? "private key" : "recovery phrase";
    console.log(`\nAnyone who sees your ${what} can take everything in '${clean(w.name)}'. Make sure nobody can see your screen and nothing is recording it.`);
    const typed = await this.term.ask('Type "show" to continue: ');
    if (typed?.trim() !== "show") return void console.log("Cancelled.");
    for (let i = 1; i <= MAX_TRIES; i++) {
      let pin: string | null = await this.term.askHidden(`PIN for '${clean(w.name)}' (Enter to cancel): `);
      if (!pin) return void console.log("Cancelled.");
      let secret: { kind: string; value: string } | null = null;
      try {
        secret = await this.walletCore.call<{ kind: string; value: string }>("wallet.showPhrase", { name: w.name, passphrase: pin });
      } catch (e) {
        if (!/passphrase|decrypt|wrong|invalid|pin/i.test(e instanceof Error ? e.message : String(e))) throw e;
        console.log("That PIN didn't work.");
        await new Promise((r) => setTimeout(r, 1_000 * i));
        continue;
      } finally {
        pin = null;
      }
      try {
        const lines = secret.kind === "mnemonic" ? phraseLines(secret.value.trim().split(/\s+/)) : [secret.value];
        await this.term.showSecret([`${what[0]!.toUpperCase()}${what.slice(1)} for '${w.name}':`, "", ...lines]);
        if (secret.kind === "mnemonic") await this.verifyWords(secret.value.trim().split(/\s+/));
      } finally {
        secret = null;
      }
      return;
    }
    console.log("Three wrong PINs. Nothing was shown.");
  }

  /** This account's saved transactions, newest first. */
  private async printHistory(): Promise<void> {
    const status = await this.sc.call<{ chainId: string | null }>("status");
    const rows = status.chainId ? await this.history.list(status.chainId, this.from) : null;
    if (rows === null) return void console.log(`Transaction history needs an open device profile.`);
    if (!rows.length) return void console.log("No transactions from this account yet.");
    printTable(
      `HISTORY ${this.from} (${rows.length})`,
      rows.map((t): [string, string] => [
        new Date(t.createdAt).toLocaleString(),
        `${t.status}${t.receiptStatus === 0 ? " (reverted)" : ""}${t.blockNumber ? ` block ${t.blockNumber}` : ""}  nonce ${t.nonce}  ${t.txHash}`,
      ]),
    );
  }

  /** Shows the local security models and offers to download the missing ones (each needs a yes). */
  private async models(): Promise<void> {
    const cfg = runConfig(this.args);
    printModels(cfg);
    const m = modelState(cfg);
    if (!m.guard.installed) await pullSecurityModel("guard", cfg, this.term);
    if (!m.toolGuard.installed) await pullSecurityModel("toolguard", cfg, this.term);
    if (!m.judge.installed) await pullSecurityModel("judge", cfg, this.term);
    console.log("A stage that is on uses its model from the next message on. One you turned off stays off until you start again without --off.");
  }

  // ---- the agent ------------------------------------------------------------------------------

  /**
   * A gift link (or its payload) or a gift code in a line: it opens a gift, so the line goes nowhere (not the agent,
   * Prompt Guard's sidecar call, the turn trace or the prompt history). True when the line was stopped.
   */
  private giftSecret(line: string, text: string): boolean {
    if (!findGiftSecret(text)) return false;
    this.term.dropFromHistory(line);
    console.log(`${GIFT_TEXT.secret} The line was dropped from history.`);
    return true;
  }

  private async message(line: string, text: string): Promise<void> {
    // Typed lines were checked in loop() already; /voice transcripts reach here without that check.
    if (this.giftSecret(line, text)) return;
    if (!this.agentSetup) {
      this.agentSetup = makeAgent(this.args, this.sc, undefined, this.prefs ?? undefined, this.history.wallet, this.term);
      if (!this.args.b.has("--fake-llm") && !this.warmed) {
        this.warmed = true;
        await printWarm(this.sc).catch((e: unknown) => console.log(`LLM warm-up failed: ${errText(e)}`));
      }
    }
    const ctx = this.wallet ? { wallet: this.wallet.name, from: this.from } : undefined;
    const sentAt = Date.now();
    const r: HarnessResponse = await this.unlocked(() => this.agentSetup!.agent.handleMessage({ sessionId: this.conversation, text, ctx }));
    if (r.audit.intent?.input_flags.includes("contains_secret") || looksSecret(text)) {
      this.term.dropFromHistory(line);
      console.log("Your message looked like it held a recovery phrase or key. It was removed before anything else ran and dropped from this session's history. Never type it into chat.");
    }
    printResponse(r, { audit: this.audit });
    const fallback = await this.llmFallback();
    if (fallback && fallback.at >= sentAt) console.log(`     ${clean(fallbackNote(fallback))}`);
    const contactHint = terminalContactHint(r.audit.rule);
    if (contactHint) console.log(contactHint);
    const b = this.agentSetup.budget;
    if (b) console.log(`     ${b.used()}/${b.max} LLM calls used this run`);
    if (this.voice) {
      // before the PIN prompt: the card's values next to the spoken request they came from
      if (r.kind === "draft") printTable("VOICE CHECK: what PAWS read from the text you confirmed", voiceCheckRows(this.voice, r));
      if (r.kind !== "clarify" && r.kind !== "tx_form") this.voice = null; // tx_form is a clarify with a prefilled form
    }
    if (r.kind === "draft" && ctx) await signDraft(this.sc, this.term, r, ctx, !this.args.b.has("--no-wait"), this.history);
    if (r.kind === "gift") {
      if (ctx && this.history.wallet) await this.gift(this.history.wallet, r.request, ctx);
      else console.log("     Open a wallet (with local data unlocked) for gifts.");
    }
    if (r.kind === "token") {
      // Followed tokens: the encrypted local data needs no wallet; a change is saved only after a y/N here.
      if (this.history.wallet) await this.tokens(this.history.wallet, r.request);
      else console.log("     Followed tokens need encrypted local data (run without --no-storage).");
    }
    if (r.kind === "payment_link") {
      if (ctx && this.history.wallet) await signPaymentLink(this.history.wallet, this.term, r, ctx.wallet);
      else console.log("     Open a wallet (with local data unlocked) to sign this payment request.");
    }
    await this.showPrefs();
  }

  /** A gift request from chat: the same functions as `pnpm harness gift`, missing values asked here, the PIN last. */
  private async gift(core: Pick<LocalData, "call">, request: Extract<HarnessResponse, { kind: "gift" }>["request"], ctx: { wallet: string; from: string }): Promise<void> {
    try {
      await runGiftRequest({ core, term: this.term, sc: this.sc, history: this.history }, request, { ...ctx, wait: !this.args.b.has("--no-wait") });
    } catch (e) {
      console.log(e instanceof Declined ? `Cancelled: ${clean(e.message)}` : `Gift not done: ${errText(e)}`);
    }
  }

  /** A followed-token request from chat: the app's reply and card code over paws-storage, a change only after y/N. */
  private async tokens(core: Pick<LocalData, "call">, request: Extract<HarnessResponse, { kind: "token" }>["request"]): Promise<void> {
    try {
      await runTokenRequest(core, this.term, request);
    } catch (e) {
      console.log(`     Followed tokens not changed: ${errText(e)}`);
    }
  }

  // ---- preferences from chat ----------------------------------------------------------------------

  /** After a reply: what was saved (with undo), then a yes/no for each question. */
  private async showPrefs(): Promise<void> {
    if (!this.prefs) return;
    await this.prefs.idle();
    const events = this.prefEvents.splice(0);
    for (const e of events) {
      if (e.type === "saved") console.log(`     ${e.label}. Undo with /prefs undo.`);
    }
    for (const e of events) {
      if (e.type !== "asked") continue;
      if (await this.term.confirm(`     ${e.item.label}`)) {
        console.log((await this.prefs.confirm(e.item.id)) ? "     Saved." : "     Not saved: it's no longer valid, or local data is locked.");
      } else {
        this.prefs.dismiss(e.item.id);
      }
    }
    this.prefEvents.length = 0;
  }

  /** /prefs: the saved settings; /prefs undo: put back the display currency before the last automatic save. */
  private async prefsCommand(arg: string | undefined): Promise<void> {
    if (!this.prefs) return void console.log("Settings from chat need encrypted local data, so they're off with --no-storage.");
    if (arg === "undo") {
      return void console.log((await this.prefs.undo()) ? "Display currency put back." : "Nothing to undo.");
    }
    if (arg) return void console.log("/prefs   /prefs undo");
    const saved = await this.prefs.get().catch(() => null);
    if (!saved) return void console.log("Local data is locked, so saved settings can't be read.");
    const network = typeof saved.default_network === "string" && Object.hasOwn(CHAINS, saved.default_network) ? CHAINS[saved.default_network]!.name : null;
    const account = typeof saved.default_account === "string" ? saved.default_account.split(":").pop()! : null;
    console.log(`Display currency  ${typeof saved.display_currency === "string" ? clean(saved.display_currency) : "(not set)"}`);
    console.log(`Default network   ${network ?? "(not set)"}`);
    console.log(`Default account   ${account ? clean(`${account.slice(0, 6)}…${account.slice(-4)}`) : "(not set)"}`);
    console.log("These go into the agent's instructions as plain settings. Saving them from chat: currency at once (undo with /prefs undo), network and account only after a yes.");
  }
}

export const TERMINAL_UNKNOWN_RECIPIENT_RULES: ReadonlySet<string> = new Set([
  "precheck.recipient.unknown_name",
  "precheck.unknown_recipient",
]);

/** Returns the terminal-only hint when a named recipient lookup fails because CLI has no contacts. */
export function terminalContactHint(rule: string): string | null {
  return TERMINAL_UNKNOWN_RECIPIENT_RULES.has(rule)
    ? "     Contacts aren't available in the terminal version (on purpose: no address book on this laptop). Use the 0x address."
    : null;
}

/** `pnpm harness start` (and `chat`, which opens --wallet directly). */
export async function runSession(args: Args, preselect?: string): Promise<number> {
  if (preselect && args.b.has("--no-storage")) throw new Error("Opening a wallet requires the encrypted device profile. Run without --no-storage.");
  if (!process.stdin.isTTY || !process.stdout.isTTY || !process.stderr.isTTY) {
    throw new Error("the session needs an interactive terminal: PINs and recovery phrases are only typed at hidden prompts, so piped input is refused");
  }
  const term = new Terminal();
  let sc: Sidecar | null = null;
  let history: TxHistory | null = null;
  try {
    // Before the sidecar starts: it reads the switches once, so a stage turned off here must be in its environment.
    addOff(args, await checkModels(term, args));
    sc = newSidecar(args);
    // Tor starts with the sidecar; chain reads wait for it (Sidecar.call), so the chain id isn't known yet.
    console.log("PAWS terminal session on the Sepolia test network (chain reads go only through Tor).");
    printSwitches(await sidecarPlatform(sc, ablation(args).overrides).security.config(), ablation(args).flagged);
    // The app's order: local data (device password) first, then wallets. Nothing signs without it.
    history = await openLocalData(term, args, readOnlyHistory);
    if (history.wallet) sc.useWalletCore(history.wallet);
    const session = new Session(args, sc, term, history);
    if (history.wallet && !(await session.chooseWallet(preselect))) return 0;
    await session.loop();
    return 0;
  } finally {
    term.close();
    if (sc && history?.wallet) await settleOnExit(sc, history.wallet);
    history?.close(); // locks local data: the helper zeroizes the key and releases the profile
    sc?.stop();
  }
}
