/**
 * Manage wallets in the Rust wallet core from the terminal.
 *
 *   pnpm --filter @paws/core wallet create <name>          asks for a new 4-digit PIN twice (hidden)
 *   pnpm --filter @paws/core wallet import <name> [--private-key]   existing wallet from its 12/24 words
 *                                                          (or an EVM private key); asks for them hidden
 *   pnpm --filter @paws/core wallet list                   names only, no passphrase needed
 *   pnpm --filter @paws/core wallet accounts <wallet>
 *   pnpm --filter @paws/core wallet account add <wallet> [--name <label>]   MetaMask-style "Add account"
 *   pnpm --filter @paws/core wallet account rename <wallet> <number> <label>
 *   pnpm --filter @paws/core wallet show-phrase <wallet>   prints the recovery phrase
 *   pnpm --filter @paws/core wallet balance <wallet> [--account <n|address>] [--network sepolia]
 *   pnpm --filter @paws/core wallet send <wallet> --to <address> --amount <ETH> [--account <n|address>] [--network sepolia] [--wait <seconds>]
 *   pnpm --filter @paws/core wallet tx-status <tx hash> [--network sepolia]
 *
 * balance / send / tx-status need SEPOLIA_RPC_URL (no public fallback) and go through Tor
 * (server/rpcTransport.ts; the first start can take a minute); see cli/txCommands.ts.
 * send always prompts for the PIN and for a typed "yes".
 *
 * Options: --vault <dir> sets the transaction lease directory.
 * Enter PINs and passwords at hidden terminal prompts.
 */
import { createInterface } from "node:readline";
import { isAddress, parseEther } from "viem";
import { runBalance, runSend, runTxStatus, type SendIO } from "./txCommands";
import { waitForTor } from "./harness/sidecar";
import { SUPPORTED_NETWORKS } from "../src/chain/endpoint";
import { closeCliTransport } from "../server/rpcTransport";
import { transactionRoot } from "../src/wallet/localPaths";
import { validatePin, validateWalletName } from "../src/wallet/validation";
import { openWalletCore, type WalletAccount, type WalletCore, type WalletView } from "./walletCore";

function promptHidden(question: string): Promise<string> {
  if (!process.stdin.isTTY) {
    return Promise.reject(new Error("An interactive terminal is required to enter the device password or wallet PIN."));
  }
  return new Promise((done) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    // Echo the question only, not the keystrokes
    (rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput = (s) => {
      if (s.includes(question)) process.stdout.write(s);
    };
    rl.question(question, (answer) => {
      rl.close();
      process.stdout.write("\n");
      done(answer);
    });
  });
}

/** Visible one-line answer, used for the exact "yes" that approves a transaction. */
function promptVisible(question: string): Promise<string> {
  if (!process.stdin.isTTY) return Promise.reject(new Error("No terminal to ask for approval."));
  return new Promise((done) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl.question(question, (answer) => {
      rl.close();
      done(answer);
    });
  });
}

/**
 * I/O for `send`: the PIN comes from the hidden prompt and approval from the visible prompt.
 */
function sendIO(): SendIO {
  return {
    print: (line = "") => console.log(line),
    askHidden: (question) => promptHidden(question),
    ask: (question) => promptVisible(question),
    interactive: !!process.stdin.isTTY && !!process.stdout.isTTY,
  };
}

/** Only the RPC endpoint variables (e.g. SEPOLIA_RPC_URL) are handed to the chain commands. */
function rpcEnv(): Record<string, string | undefined> {
  return Object.fromEntries(Object.values(SUPPORTED_NETWORKS).map((n) => [n.rpcEnvVar, process.env[n.rpcEnvVar]]));
}

async function readPassphrase({ confirm = false } = {}): Promise<string> {
  if (!confirm) return promptHidden("PIN: ");
  const first = await promptHidden("New 4-digit PIN: ");
  validatePin(first);
  if ((await promptHidden("Repeat PIN: ")) !== first) throw new Error("PINs do not match.");
  return first;
}

/** Every accepted option, with the commands it belongs to (undefined: any command, as before). */
const OPTIONS: Record<string, readonly string[] | undefined> = {
  "--vault": undefined,
  "--name": undefined,
  "--private-key": ["import"],
  "--to": ["send"],
  "--from": ["pool-deposit", "stealth-scan"],
  "--tx": ["pool-note-status", "pool-withdraw", "pool-withdraw-self", "pool-ragequit"],
  "--commitment": ["pool-note-status", "pool-withdraw", "pool-withdraw-self", "pool-ragequit"],
  "--amount": ["send", "pool-deposit", "pool-withdraw", "pool-withdraw-self"],
  "--account": ["balance", "send"],
  "--network": ["balance", "send", "tx-status"],
  "--wait": ["send"],
};
/** Options that are on/off switches and take no value. */
const SWITCHES = new Set(["--private-key"]);

function parseArgs(argv: string[]) {
  const rest: string[] = [];
  const values = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith("--")) {
      rest.push(arg);
      continue;
    }
    if (!Object.hasOwn(OPTIONS, arg)) throw new Error(`Unknown option '${arg}'.\n${USAGE}`);
    if (values.has(arg)) throw new Error(`${arg} was given twice.`); // never guess which recipient/amount was meant
    if (SWITCHES.has(arg)) {
      values.set(arg, "");
      continue;
    }
    const v = argv[++i];
    if (!v || v.startsWith("--")) throw new Error(`${arg} needs a value.`);
    values.set(arg, v);
  }
  const cmd = rest[0];
  for (const option of values.keys()) {
    const commands = OPTIONS[option];
    if (commands && !commands.includes(cmd ?? "")) throw new Error(`${option} is not an option of '${cmd ?? ""}'.\n${USAGE}`);
  }
  const flags = {
    to: values.get("--to"),
    from: values.get("--from"),
    tx: values.get("--tx"),
    commitment: values.get("--commitment"),
    amount: values.get("--amount"),
    account: values.get("--account"),
    network: values.get("--network"),
    wait: values.get("--wait"),
  };
  return {
    cmd,
    name: rest[1],
    args: rest.slice(1),
    label: values.get("--name"),
    vault: values.get("--vault") ?? transactionRoot(),
    privateKey: values.has("--private-key"),
    flags,
  };
}

const USAGE = `usage:
  wallet create <name>
  wallet import <name> [--private-key]
  wallet list
  wallet stealth-meta <wallet>                        Show wallet stealth meta-address and ERC-6538 status
  wallet stealth-register <wallet>                    Register wallet stealth meta-address on ERC-6538
  wallet stealth-scan <wallet> [--from <block>]       Scan ERC-5564 announcements for incoming payments
  wallet stealth-list <wallet>                        List recognized stealth addresses and balances
  wallet pool-status                                  Verified Sepolia privacy pool deposit status
  wallet pool-withdrawal-status                       Verified roots and withdrawal contract pins
  wallet pool-scan <wallet> <from-block> <to-block>   Recover ETH notes in up to 256 finalized blocks
  wallet pool-note-status <wallet> --tx <hash> [--commitment <hex>]  Check recovered note state
  wallet pool-registration <wallet>                  Verified registration status for the wallet's pool account
  wallet pool-register <wallet>                      Review and submit one missing Keystore registration step
  wallet pool-deposit <wallet> --from <stealth> --amount <ETH>       Deposit ETH directly from a stealth address
  wallet pool-withdraw <wallet> --tx <hash> --amount <ETH> [--commitment <hex>]  Partial 1x1 relay withdraw to main
  wallet pool-withdraw-self <wallet> --tx <hash> --amount <ETH> [--commitment <hex>]  Withdraw to main, sent by main itself (no relayer, no fee)
  wallet pool-ragequit <wallet> --tx <hash> [--commitment <hex>]     Ragequit an unapproved deposit to pool owner
  wallet pool-reconcile <wallet>                     Check finality of a pending pool tx or withdrawal relay
  wallet accounts <wallet>
  wallet account add <wallet> [--name <label>]
  wallet account rename <wallet> <account number> <label>
  wallet show-phrase <wallet>
  wallet balance <wallet> [--account <number|address>] [--network sepolia]
  wallet send <wallet> --to <address> --amount <ETH> [--account <number|address>] [--network sepolia] [--wait <seconds>]
  wallet tx-status <transaction hash> [--network sepolia]
options: --vault <dir> (transaction leases)
balance, send and tx-status need SEPOLIA_RPC_URL (your Sepolia RPC endpoint, https) and go through Tor`;

function printAccounts(accounts: WalletAccount[]) {
  for (const a of accounts) console.log(`  #${String(a.index + 1).padEnd(3)} ${a.name.padEnd(20)} ${a.address}`);
}

type PoolPendingView = {
  kind?: "tx" | "relay";
  status: string;
  hash?: string;
  payloadHash?: string;
  quoteExpired?: boolean;
  detail?: string;
  [k: string]: unknown;
};

function requireHex32(value: string | undefined, label: string): string {
  if (!value || !/^0x[0-9a-fA-F]{64}$/.test(value)) {
    throw new Error(`${label} must be a 32-byte 0x hex string.`);
  }
  return value;
}

function parsePositiveWei(amountEth: string | undefined): string {
  if (!amountEth) throw new Error("--amount <ETH> is required.");
  let wei: bigint;
  try {
    wei = parseEther(amountEth);
  } catch {
    throw new Error("Invalid --amount ETH value.");
  }
  if (wei <= 0n) throw new Error("Amount must be greater than zero.");
  return wei.toString();
}

async function runPoolTxFlow(
  call: WalletCore["call"],
  name: string,
  spec: {
    noun: string;
    prepareMethod: string;
    prepareParams: (pin: string) => Record<string, unknown>;
    approveMethod: string;
    submitMethod: string;
  },
) {
  const pending = await call<PoolPendingView>("wallet.poolReconcile", { name });
  if (pending.kind === "relay") {
    console.log(JSON.stringify(pending, null, 2));
    throw new Error("Resolve the pending pool withdrawal relay before signing a pool transaction.");
  }
  if (pending.status === "signed") {
    console.log(`Previously approved transaction ${pending.hash} is saved.`);
    const action = (await promptVisible("Type yes to submit it, or discard to remove the unsubmitted transaction: ")).trim();
    if (action === "yes") console.log(JSON.stringify(await call(spec.submitMethod, { name, hash: pending.hash }), null, 2));
    if (action === "discard") console.log(JSON.stringify(await call("wallet.poolDiscard", { name, hash: pending.hash }), null, 2));
    return;
  }
  if (pending.status === "awaitingFinality" || pending.status === "receiptUnavailable") {
    if (pending.detail) console.log(pending.detail);
    console.log(`Transaction ${pending.hash} may still settle.`);
    if ((await promptVisible("Type retry to rebroadcast the same signed bytes: ")).trim() === "retry") {
      console.log(JSON.stringify(await call(spec.submitMethod, { name, hash: pending.hash, retry: true }), null, 2));
    }
    return;
  }
  if (pending.status !== "none" && pending.status !== "confirmed") {
    console.log(JSON.stringify(pending, null, 2));
    return;
  }
  const review = await call<{ digest: string }>(spec.prepareMethod, spec.prepareParams(await readPassphrase()));
  console.log(JSON.stringify(review, null, 2));
  if ((await promptVisible(`Type yes to approve these exact ${spec.noun} terms: `)).trim() !== "yes") return;
  const signed = await call<{ hash: string }>(spec.approveMethod, { name, digest: review.digest, pin: await readPassphrase() });
  console.log(`Saved ${signed.hash}. Use pool-reconcile to check finality.`);
  console.log(JSON.stringify(await call(spec.submitMethod, { name, hash: signed.hash }), null, 2));
}

async function runPoolWithdrawFlow(
  call: WalletCore["call"],
  name: string,
  txHash: string,
  amountWei: string,
  commitment?: string,
) {
  const pending = await call<PoolPendingView>("wallet.poolReconcile", { name });
  // Reconcile clears a settled transaction (confirmed or reverted), so only an unsettled one blocks.
  if (pending.kind === "tx" && pending.status !== "confirmed" && pending.status !== "reverted") {
    console.log(JSON.stringify(pending, null, 2));
    throw new Error("Finish or reconcile the pending pool transaction before requesting a withdrawal.");
  }
  if (pending.kind === "relay") {
    console.log(JSON.stringify(pending, null, 2));
    if (pending.status === "prepared") {
      const action = (await promptVisible(
        pending.quoteExpired
          ? "Prepared relay quote expired. Type discard to cancel before submission: "
          : "Previously approved relay payload is saved. Type yes to submit it, or discard to remove it: ",
      )).trim();
      if (action === "yes" && !pending.quoteExpired) {
        console.log(JSON.stringify(await call("wallet.poolSubmitWithdraw", { name, payloadHash: pending.payloadHash }), null, 2));
      } else if (action === "discard") {
        console.log(JSON.stringify(await call("wallet.poolDiscardRelay", { name, payloadHash: pending.payloadHash }), null, 2));
      }
    }
    return;
  }
  if (pending.kind === "tx") console.log(JSON.stringify(pending, null, 2));
  else if (pending.status !== "none") {
    console.log(JSON.stringify(pending, null, 2));
    return;
  }
  const review = await call<{ digest: string }>("wallet.poolPrepareWithdraw", {
    name,
    txHash,
    ...(commitment ? { commitment } : {}),
    amountWei,
    pin: await readPassphrase(),
  });
  console.log(JSON.stringify(review, null, 2));
  if ((await promptVisible("Type yes to approve these exact withdrawal terms: ")).trim() !== "yes") return;
  const prepared = await call<{ payloadHash: string }>("wallet.poolApproveWithdraw", {
    name,
    digest: review.digest,
    pin: await readPassphrase(),
  });
  console.log(`Prepared relay payload ${prepared.payloadHash}.`);
  console.log(JSON.stringify(await call("wallet.poolSubmitWithdraw", { name, payloadHash: prepared.payloadHash }), null, 2));
}

async function run(options: ReturnType<typeof parseArgs>, core: WalletCore | null) {
  const { cmd, name, args, label, vault, privateKey, flags } = options;
  let torReady: Promise<void> | null = null;
  const call: WalletCore["call"] = (method, params) => {
    if (!core) throw new Error("The wallet core is not open.");
    if (method.startsWith("wallet.stealth") || method.startsWith("wallet.pool")) {
      torReady ??= waitForTor(() => core!.call("wallet.network", { method: "network.health" })).catch((error: unknown) => {
        torReady = null;
        throw error;
      });
      return torReady.then(() => core!.call(method, params));
    }
    return core.call(method, params);
  };
  switch (cmd) {
    case "stealth-meta": {
      if (!name || args.length !== 1) throw new Error(USAGE);
      validateWalletName(name);
      console.log(JSON.stringify(await call("wallet.stealthMeta", { wallet: name }), null, 2));
      return;
    }
    case "stealth-register": {
      if (!name || args.length !== 1) throw new Error(USAGE);
      validateWalletName(name);
      const current = await call<{ meta: string; main: string; registered: boolean }>("wallet.stealthMeta", { wallet: name });
      console.log(JSON.stringify(current, null, 2));
      if (current.registered) return;
      if ((await promptVisible("Type yes to register this stealth meta-address on ERC-6538: ")).trim() !== "yes") return;
      console.log(JSON.stringify(await call("wallet.stealthRegister", { wallet: name, pin: await readPassphrase() }), null, 2));
      return;
    }
    case "stealth-scan": {
      if (!name || args.length !== 1) throw new Error(USAGE);
      validateWalletName(name);
      let fromBlock: number | undefined;
      if (flags.from !== undefined) {
        if (!/^\d+$/.test(flags.from)) throw new Error("--from must be a block number.");
        fromBlock = Number(flags.from);
      }
      console.log(JSON.stringify(await call("wallet.stealthScan", {
        wallet: name,
        ...(fromBlock !== undefined ? { fromBlock } : {}),
      }), null, 2));
      return;
    }
    case "stealth-list": {
      if (!name || args.length !== 1) throw new Error(USAGE);
      validateWalletName(name);
      console.log(JSON.stringify(await call("wallet.stealthList", { wallet: name }), null, 2));
      return;
    }
    case "pool-status": {
      if (name) throw new Error(USAGE);
      console.log(JSON.stringify(await call("wallet.poolState"), null, 2));
      return;
    }
    case "pool-withdrawal-status": {
      if (name) throw new Error(USAGE);
      console.log(JSON.stringify(await call("wallet.poolWithdrawalState"), null, 2));
      return;
    }
    case "pool-scan": {
      if (!name || args.length !== 3 || !args[1] || !args[2] || !/^\d+$/.test(args[1]) || !/^\d+$/.test(args[2])) throw new Error(USAGE);
      validateWalletName(name);
      const fromBlock = Number(args[1]);
      const toBlock = Number(args[2]);
      if (!Number.isSafeInteger(fromBlock) || !Number.isSafeInteger(toBlock) || fromBlock < 1
          || toBlock < fromBlock || toBlock - fromBlock >= 256) throw new Error("Scan up to 256 finalized blocks at a time.");
      console.log(JSON.stringify(await call("wallet.poolScan", {
        name, fromBlock, toBlock, pin: await readPassphrase(),
      }), null, 2));
      return;
    }
    case "pool-note-status": {
      if (!name || args.length !== 1) throw new Error(USAGE);
      validateWalletName(name);
      const txHash = requireHex32(flags.tx, "--tx");
      const commitment = flags.commitment ? requireHex32(flags.commitment, "--commitment") : undefined;
      console.log(JSON.stringify(await call("wallet.poolNoteStatus", {
        name,
        txHash,
        ...(commitment ? { commitment } : {}),
        pin: await readPassphrase(),
      }), null, 2));
      return;
    }
    case "pool-registration": {
      if (!name) throw new Error(USAGE);
      validateWalletName(name);
      const pin = await readPassphrase();
      console.log(JSON.stringify(await call("wallet.poolRegistration", { name, pin }), null, 2));
      return;
    }
    case "pool-register": {
      if (!name || args.length !== 1) throw new Error(USAGE);
      validateWalletName(name);
      await runPoolTxFlow(call, name, {
        noun: "registration",
        prepareMethod: "wallet.poolPrepareRegistration",
        prepareParams: (pin) => ({ name, pin }),
        approveMethod: "wallet.poolApproveRegistration",
        submitMethod: "wallet.poolSubmitRegistration",
      });
      return;
    }
    case "pool-deposit": {
      if (!name || args.length !== 1) throw new Error(USAGE);
      validateWalletName(name);
      if (!flags.from || !isAddress(flags.from)) throw new Error("--from <stealthAddress> must be a valid address.");
      const amountWei = parsePositiveWei(flags.amount);
      await runPoolTxFlow(call, name, {
        noun: "pool deposit",
        prepareMethod: "wallet.poolPrepareDeposit",
        prepareParams: (pin) => ({ name, from: flags.from, amountWei, pin }),
        approveMethod: "wallet.poolApproveDeposit",
        submitMethod: "wallet.poolSubmitDeposit",
      });
      return;
    }
    case "pool-withdraw": {
      if (!name || args.length !== 1) throw new Error(USAGE);
      validateWalletName(name);
      const txHash = requireHex32(flags.tx, "--tx");
      const commitment = flags.commitment ? requireHex32(flags.commitment, "--commitment") : undefined;
      const amountWei = parsePositiveWei(flags.amount);
      await runPoolWithdrawFlow(call, name, txHash, amountWei, commitment);
      return;
    }
    case "pool-withdraw-self": {
      if (!name || args.length !== 1) throw new Error(USAGE);
      validateWalletName(name);
      const txHash = requireHex32(flags.tx, "--tx");
      const commitment = flags.commitment ? requireHex32(flags.commitment, "--commitment") : undefined;
      const amountWei = parsePositiveWei(flags.amount);
      await runPoolTxFlow(call, name, {
        noun: "direct withdrawal",
        prepareMethod: "wallet.poolPrepareDirectWithdraw",
        prepareParams: (pin) => ({ name, txHash, ...(commitment ? { commitment } : {}), amountWei, pin }),
        approveMethod: "wallet.poolApproveDirectWithdraw",
        submitMethod: "wallet.poolSubmitDirectWithdraw",
      });
      return;
    }
    case "pool-ragequit": {
      if (!name || args.length !== 1) throw new Error(USAGE);
      validateWalletName(name);
      const txHash = requireHex32(flags.tx, "--tx");
      const commitment = flags.commitment ? requireHex32(flags.commitment, "--commitment") : undefined;
      await runPoolTxFlow(call, name, {
        noun: "pool ragequit",
        prepareMethod: "wallet.poolPrepareRagequit",
        prepareParams: (pin) => ({ name, txHash, ...(commitment ? { commitment } : {}), pin }),
        approveMethod: "wallet.poolApproveRagequit",
        submitMethod: "wallet.poolSubmitRagequit",
      });
      return;
    }
    case "pool-reconcile": {
      if (!name) throw new Error(USAGE);
      validateWalletName(name);
      console.log(JSON.stringify(await call("wallet.poolReconcile", { name }), null, 2));
      return;
    }
    case "create": {
      if (!name) throw new Error(USAGE);
      validateWalletName(name);
      const w = await call<WalletView>("wallet.create", { name, passphrase: await readPassphrase({ confirm: true }) });
      console.log(`Created wallet '${w.name}' (protected with your PIN)`);
      console.log(`  EVM address: ${w.accounts[0]?.address ?? "-"}`);
      console.log("Without the PIN the wallet can't be opened here; keep the recovery phrase safe too.");
      break;
    }
    case "import": {
      if (!name) throw new Error(USAGE);
      validateWalletName(name);
      // Never an argument or environment variable: hidden prompt only, so it can't land in shell history
      const secret = await promptHidden(privateKey ? "Private key (hidden): " : "Recovery phrase, words separated by spaces (hidden): ");
      console.log("Now choose a 4-digit PIN to protect it on this computer.");
      const w = await call<WalletView>("wallet.import", { name, passphrase: await readPassphrase({ confirm: true }), ...(privateKey ? { privateKey: secret } : { mnemonic: secret }) });
      console.log(`Imported wallet '${w.name}' (protected with your PIN)`);
      console.log(`  EVM address: ${w.accounts[0]?.address ?? "-"}`);
      if (privateKey) console.log("Imported from a private key: it has exactly one account.");
      break;
    }
    case "list": {
      const wallets = await call<{ name: string }[]>("wallet.list");
      if (!wallets.length) console.log("No wallets yet. Create one with: wallet create <name>");
      for (const w of wallets) console.log(`  ${w.name}`);
      break;
    }
    case "accounts": {
      if (!name) throw new Error(USAGE);
      const { accounts } = await call<WalletView>("wallet.unlock", { name, passphrase: await readPassphrase() });
      console.log(`Wallet '${name}': ${accounts.length} account${accounts.length === 1 ? "" : "s"}`);
      printAccounts(accounts);
      break;
    }
    case "account": {
      const [sub, wallet, num, newLabel] = args;
      if (sub === "add" && wallet) {
        await call("wallet.unlock", { name: wallet, passphrase: await readPassphrase() });
        const { accounts } = await call<WalletView>("wallet.addAccount", { name: wallet, label });
        const a = accounts.at(-1);
        if (!a) throw new Error("No account was returned.");
        console.log(`Added ${a.name} to '${wallet}'`);
        printAccounts([a]);
      } else if (sub === "rename" && wallet && num && newLabel) {
        const n = Number(num);
        if (!Number.isInteger(n) || n < 1) throw new Error("Account number must be 1, 2, 3, … (see `wallet accounts`).");
        await call("wallet.unlock", { name: wallet, passphrase: await readPassphrase() });
        await call("wallet.renameAccount", { name: wallet, index: n - 1, label: newLabel });
        console.log(`Renamed account #${n} to '${newLabel}'`);
      } else throw new Error(USAGE);
      break;
    }
    case "show-phrase": {
      if (!name) throw new Error(USAGE);
      validateWalletName(name);
      // Terminal only: refuse when stdout is piped or redirected, so the phrase can't end up in a file or log
      if (!process.stdin.isTTY || !process.stdout.isTTY) {
        throw new Error("show-phrase only runs in an interactive terminal (not piped or redirected).");
      }
      console.log("Anyone who sees your recovery phrase controls this wallet. Make sure nobody is watching your screen.");
      const secret = await call<{ kind: WalletView["kind"]; value: string }>("wallet.showPhrase", { name, passphrase: await promptHidden("PIN: ") });
      console.log(
        secret.kind === "mnemonic"
          ? "\nRecovery phrase (write the words down in order and keep them offline):\n"
          : "\nThis wallet was imported from a private key. Its private key (keep it offline):\n",
      );
      console.log(`  ${secret.value}\n`);
      secret.value = "";
      await promptHidden("Press Enter when you have written it down. The screen will be cleared.");
      process.stdout.write("\x1b[2J\x1b[3J\x1b[H"); // clear screen and scrollback
      break;
    }
    case "balance": {
      if (!name || args.length !== 1) throw new Error(USAGE);
      validateWalletName(name);
      const r = await runBalance(
        { wallet: name, account: flags.account, network: flags.network },
        { print: (line = "") => console.log(line), readPassphrase: () => readPassphrase() },
        { env: rpcEnv(), accounts: async (wallet, passphrase) => (await call<WalletView>("wallet.unlock", { name: wallet, passphrase })).accounts },
      );
      if (!r.ok) process.exitCode = 1;
      break;
    }
    case "send": {
      if (!name || args.length !== 1) throw new Error(USAGE);
      validateWalletName(name);
      const r = await runSend(
        { wallet: name, to: flags.to, amount: flags.amount, account: flags.account, network: flags.network, wait: flags.wait, vault },
        sendIO(),
        { env: rpcEnv() },
      );
      if (!r.ok) process.exitCode = 1;
      break;
    }
    case "tx-status": {
      if (!name || args.length !== 1) throw new Error(USAGE);
      const r = await runTxStatus({ hash: name, network: flags.network }, { print: (line = "") => console.log(line) }, { env: rpcEnv() });
      if (!r.ok) process.exitCode = 1;
      break;
    }
    default:
      throw new Error(USAGE);
  }
}

const COMMANDS = new Set([
  "create", "import", "list",
  "stealth-meta", "stealth-register", "stealth-scan", "stealth-list",
  "pool-status", "pool-withdrawal-status", "pool-registration", "pool-scan",
  "pool-note-status", "pool-register", "pool-deposit", "pool-withdraw", "pool-withdraw-self", "pool-ragequit", "pool-reconcile",
  "accounts", "account", "show-phrase", "balance", "send", "tx-status",
]);

const INTERACTIVE_COMMANDS = new Set([
  "stealth-register", "pool-registration", "pool-scan", "pool-note-status",
  "pool-register", "pool-deposit", "pool-withdraw", "pool-withdraw-self", "pool-ragequit",
]);

async function main() {
  delete process.env.PAWS_OWS_PASSPHRASE;
  const options = parseArgs(process.argv.slice(2));
  const { cmd } = options;
  if (!cmd || !COMMANDS.has(cmd)) {
    throw new Error(USAGE);
  }
  if (INTERACTIVE_COMMANDS.has(cmd) && (!process.stdin.isTTY || !process.stdout.isTTY)) {
    throw new Error("This wallet command requires an interactive terminal.");
  }
  const core = cmd === "send" || cmd === "tx-status" ? null : await openWalletCore(promptHidden, cmd === "list" || cmd === "pool-status" || cmd === "pool-withdrawal-status");
  try {
    await run(options, core);
  } finally {
    await core?.close();
  }
}

main().then(
  () => {
    // balance / send / tx-status opened Tor. TorJS can keep a handle open for minutes after close(),
    // so once the output is written, exit instead of waiting for it.
    if (closeCliTransport()) process.stdout.write("", () => process.exit(process.exitCode ?? 0));
  },
  (e: unknown) => {
    const msg = e instanceof Error ? e.message : String(e);
    console.error(`error: ${msg}`);
    process.exit(1);
  },
);
