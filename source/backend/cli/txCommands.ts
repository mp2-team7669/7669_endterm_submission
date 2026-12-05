/**
 * The `wallet balance`, `wallet send` and `wallet tx-status` flows (called from cli/wallet.ts).
 *
 * Terminal I/O, the RPC client and the signer are passed in, so tests can drive the whole flow with
 * scripted answers, a mock RPC and a test signer. The real CLI passes the hidden prompt, an RPC
 * client for SEPOLIA_RPC_URL and the wallet core (Rust, cli/walletCore.ts), which signs.
 *
 * Secrets: the wallet PIN and the device password are asked here and go only to the wallet core
 * (over its pipe); they are never printed or sent to the RPC. The RPC URL is printed only in redacted form, and every message that
 * came from outside is passed through redactSecrets() first.
 */
import type { Address } from "viem";
import { balance, formatUnits } from "../src/chain/balances";
import type { ChainConfig } from "../src/chain/config";
import { fromQuantity } from "../src/chain/encoding";
import { assertRpcChain, redactSecrets, resolveNetwork, resolveRpcEndpoint, type RpcEndpoint } from "../src/chain/endpoint";
import { createRpcClient, type RpcClient } from "../src/chain/rpc";
import type { TxStatus } from "../src/chain/types";
import { getReceiptDetails, outcomeOf, statusNow, trackedFromHash, trackInMemory, watchTransaction, type WatchOutcome } from "../src/chain/watch";
import { acquireLease, LeaseBusyError } from "../src/schedule/lease";
import { EXPLORER } from "../src/swap/network";
import { broadcastSignedTransfer, type BroadcastOutcome } from "../src/tx/broadcast";
import { GAS_BUFFER_PERCENT, parseEthAmount, prepareEthTransfer, validateRecipient, type PreparedTransfer } from "../src/tx/send";
import { acceptSignedTransfer, type SignedTransfer } from "../src/tx/sign";
import { openWalletCore, type WalletAccount, type WalletCore } from "./walletCore";
import { readyCliTransport } from "../server/rpcTransport";
import { clean, signingReviewLines } from "./harness/render";

export interface OutputIO {
  print(line?: string): void;
}

/** I/O for read-only commands (balance): the wallet PIN prompt. */
export interface ReadIO extends OutputIO {
  readPassphrase(): Promise<string>;
}

/**
 * I/O for send. The PIN comes from the hidden terminal prompt (askHidden).
 */
export interface SendIO extends OutputIO {
  /** Hidden terminal prompt (keystrokes not echoed). */
  askHidden(question: string): Promise<string>;
  /** Visible terminal prompt for the approval answer. */
  ask(question: string): Promise<string>;
  /** stdin and stdout are a terminal. */
  interactive: boolean;
}

export interface TxCommandDeps {
  env: Record<string, string | undefined>;
  makeRpc?: (url: string) => RpcClient;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Block-poll interval while waiting for confirmations. */
  pollIntervalMs?: number;
}

export interface CommandResult {
  ok: boolean;
}

const DEFAULT_WAIT_SECONDS = 180;
const MAX_WAIT_SECONDS = 3600;

const eth = (wei: bigint) => `${formatUnits(wei, 18)} ETH`;
const gwei = (wei: bigint) => `${formatUnits(wei, 9)} gwei`;

/** "2" -> account #2 (index 1); "0x…" -> that address. Default #1. */
export function resolveAccount(accounts: WalletAccount[], selector = "1"): WalletAccount {
  if (/^0x/i.test(selector)) {
    const a = accounts.find((x) => x.address.toLowerCase() === selector.toLowerCase());
    if (!a) throw new Error(`This wallet has no account ${selector}. See: wallet accounts <wallet>`);
    return a;
  }
  const n = Number(selector);
  if (!Number.isInteger(n) || n < 1) throw new Error("--account must be an account number (1, 2, …) or an address.");
  const a = accounts.find((x) => x.index === n - 1);
  if (!a) throw new Error(`This wallet has no account #${n}. See: wallet accounts <wallet>`);
  return a;
}

function parseWait(value: string | undefined): number {
  if (value === undefined) return DEFAULT_WAIT_SECONDS;
  if (!/^\d+$/.test(value) || Number(value) > MAX_WAIT_SECONDS) throw new Error(`--wait must be a number of seconds from 0 to ${MAX_WAIT_SECONDS}.`);
  return Number(value);
}

/** Connects to the configured endpoint through Tor (remote RPC never goes direct). */
async function connect(chain: ChainConfig, deps: TxCommandDeps): Promise<{ endpoint: RpcEndpoint; rpc: RpcClient }> {
  const endpoint = resolveRpcEndpoint(chain, deps.env);
  const makeRpc = deps.makeRpc ?? (await torRpc());
  return { endpoint, rpc: makeRpc(endpoint.url) };
}

/** RPC clients over the process's Tor transport, once Tor is ready (server/rpcTransport.ts). */
async function torRpc(): Promise<(url: string) => RpcClient> {
  const transport = await readyCliTransport();
  return (url) => createRpcClient(url, { fetch: transport.fetch });
}

/** Runs `fn`, removing the endpoint's secrets from any error message it throws. */
async function redacting<T>(endpoint: RpcEndpoint | undefined, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (!endpoint || !(e instanceof Error)) throw e;
    e.message = redactSecrets(e.message, endpoint.url);
    throw e;
  }
}

// ---- balance ------------------------------------------------------------------------------------

export async function runBalance(
  opts: { wallet: string; account?: string; network?: string },
  io: ReadIO,
  deps: TxCommandDeps & Pick<WalletCore, "accounts">,
): Promise<CommandResult> {
  const chain = resolveNetwork(opts.network);
  const { endpoint, rpc } = await connect(chain, deps);
  const passphrase = await io.readPassphrase();
  const accounts = await deps.accounts(opts.wallet, passphrase);
  const selected = opts.account ? [resolveAccount(accounts, opts.account)] : accounts;
  return redacting(endpoint, async () => {
    await assertRpcChain(rpc, chain);
    const block = fromQuantity(await rpc.request<string>("eth_blockNumber"));
    io.print(`${chain.name} (chain id ${chain.numericId}) via ${endpoint.display}, block ${block}`);
    for (const a of selected) {
      const b = await balance({ rpc, chain }, a.address, undefined, block);
      io.print(`  #${String(a.index + 1).padEnd(3)} ${a.name.padEnd(20)} ${a.address}  ${b.formatted} ETH`);
    }
    return { ok: true };
  });
}

// ---- send ---------------------------------------------------------------------------------------

function printPreview(io: OutputIO, p: PreparedTransfer, account: WalletAccount, endpoint: RpcEndpoint) {
  const row = (label: string, value: string) => io.print(`  ${label.padEnd(18)}${value}`);
  io.print("");
  io.print("Review this transaction. Nothing has been signed yet.");
  row("Network", `${p.chain.name} (chain id ${p.tx.chainId}) via ${endpoint.display}`);
  row("From", `#${account.index + 1} ${account.name}  ${p.from}`);
  row("To", `${p.tx.to}  (account without contract code)`);
  row("Amount", `${eth(p.tx.value)}  (${p.tx.value} wei)`);
  row("Current balance", `${eth(p.balance)}  (block ${p.blockNumber})`);
  row("Nonce", String(p.tx.nonce));
  row("Gas limit", `${p.tx.gas}  (eth_estimateGas: ${p.gasEstimate}${p.tx.gas !== p.gasEstimate ? `, +${GAS_BUFFER_PERCENT}% buffer` : ""})`);
  row("Base fee", `${gwei(p.fees.baseFeePerGas)}  (next block)`);
  row("Priority fee", `${gwei(p.tx.maxPriorityFeePerGas)}  (from ${p.fees.tipSource})`);
  row("Max fee per gas", `${gwei(p.tx.maxFeePerGas)}  (2 × base fee + priority fee)`);
  row("Estimated fee", `${eth(p.estimatedFee)}  (gas × (base fee + priority fee))`);
  row("Maximum fee", `${eth(p.maxFee)}  (gas × max fee per gas)`);
  row("Maximum total", `${eth(p.maxTotal)}  (amount + maximum fee; your balance must cover this)`);
  row("Approval ID", `${p.approvalId}`);
  row("", "(hash of the unsigned transaction the wallet core will sign)");
  row("Approve within", "2 minutes");
  for (const w of p.warnings) io.print(`  WARNING: ${w}`);
  io.print("");
}

function describe(status: TxStatus, outcome: WatchOutcome, required: number): string {
  const block = status.blockNumber ? ` in block ${status.blockNumber}` : "";
  switch (outcome) {
    case "unknown":
      return "Status: not visible on the network yet.";
    case "pending":
      return "Status: pending (in the mempool, not yet in a block).";
    case "included":
      return `Status: included${block}, succeeded, ${status.confirmations}/${required} confirmations.`;
    case "confirmed":
      return `Status: CONFIRMED${block}, succeeded, ${status.confirmations} confirmations.`;
    case "reverted":
      return `Status: REVERTED${block}. The ETH did not move, but the gas fee was paid.`;
    case "replaced":
      return "Status: REPLACED. Another transaction with the same nonce was mined instead; this one will never be included.";
    case "dropped":
      return "Status: DROPPED. It left the mempool without being mined.";
  }
}

async function printReceipt(io: OutputIO, rpc: RpcClient, hash: string) {
  const r = await getReceiptDetails(rpc, hash);
  if (!r) return;
  io.print(`  Gas used ${r.gasUsed} × effective gas price ${gwei(r.effectiveGasPrice)} = actual fee ${eth(r.fee)}`);
}

function printBroadcast(io: OutputIO, outcome: BroadcastOutcome, endpoint: RpcEndpoint) {
  const labels: Record<BroadcastOutcome["status"], string> = {
    accepted: "Broadcast: accepted",
    "already-known": "Broadcast: already known",
    rejected: "Broadcast: REJECTED",
    unknown: "Broadcast: UNCLEAR",
  };
  io.print(`${labels[outcome.status]}. ${outcome.detail}`);
  if (outcome.rpcHash) io.print(`  RPC returned hash: ${redactSecrets(outcome.rpcHash, endpoint.url)}`);
  if (outcome.error) io.print(`  RPC message: ${redactSecrets(outcome.error, endpoint.url)}`);
}

/**
 * wallet send: prepare -> preview -> "yes" -> the wallet core signs (Rust), verified here -> broadcast once -> track.
 * Needs an interactive terminal; the PIN is always asked (never read from the environment).
 */
export async function runSend(
  opts: { wallet: string; to?: string; amount?: string; account?: string; network?: string; vault: string; wait?: string },
  io: SendIO,
  deps: TxCommandDeps & { wallet?: Pick<WalletCore, "accounts" | "signTransfer"> & Partial<Pick<WalletCore, "close" | "reviewTransfer">> },
): Promise<CommandResult> {
  const now = deps.now ?? Date.now;
  if (!opts.to || !opts.amount) throw new Error("wallet send needs --to <address> and --amount <ETH>.");
  if (!io.interactive) throw new Error("wallet send only runs in an interactive terminal: it asks for your PIN and your approval.");
  // Everything that can be checked without secrets or the network, first
  const chain = resolveNetwork(opts.network);
  const waitSeconds = parseWait(opts.wait);
  parseEthAmount(opts.amount);
  validateRecipient(opts.to);
  const { endpoint, rpc } = await connect(chain, deps);

  const pin = await io.askHidden("PIN: ");
  const wallet = deps.wallet ?? await openWalletCore((q) => io.askHidden(q));
  try {
    const account = resolveAccount(await wallet.accounts(opts.wallet, pin), opts.account);
    const from = account.address as Address;
    return await redacting(endpoint, async () => {
      io.print(`Preparing on ${chain.name} via ${endpoint.display}…`);
      const prepared = await prepareEthTransfer({ rpc, chain, now }, { from, to: opts.to!, amount: opts.amount! });
      printPreview(io, prepared, account, endpoint);
      const review = wallet.reviewTransfer ? await wallet.reviewTransfer(opts.wallet, prepared) : null;
      if (review) {
        io.print("=== CLEAR SIGNING REVIEW ===");
        for (const [k, v] of signingReviewLines(review)) io.print(`  ${clean(k)}: ${clean(v)}`);
        if (!review.signable) {
          io.print(`Blocked: ${review.blockReasons[0] ?? "refused by clear-signing check."}`);
          throw new Error(review.blockReasons[0] ?? "refused by clear-signing check.");
        }
      }

      const answer = await io.ask('Type "yes" to sign and send it (anything else cancels): ');
      if (answer !== "yes") {
        io.print("Cancelled. Nothing was signed or sent.");
        return { ok: false };
      }

      // Advisory lease from signing to broadcast, shared with the desktop app's manual sends and
      // scheduled payments (src/schedule/lease.ts), so two PAWS processes don't use the same nonce.
      let lease;
      try {
        lease = acquireLease(opts.vault, chain.chainId, from, `cli-${process.pid}`);
      } catch (e) {
        if (e instanceof LeaseBusyError) {
          io.print("The PAWS app is sending from this account right now (a manual send or a scheduled payment). Nothing was signed; try again shortly.");
          return { ok: false };
        }
        throw e;
      }
      let signed: SignedTransfer;
      let outcome: BroadcastOutcome;
      try {
        io.print("Signing in the wallet core…");
        signed = await acceptSignedTransfer(prepared, await wallet.signTransfer(opts.wallet, pin, prepared, review?.digest), now);
        io.print(`Signed and verified: the sender recovers to ${signed.from}, and every field matches what you approved.`);
        io.print(`Transaction hash (computed locally): ${signed.hash}`);
        io.print(`  Look it up any time: wallet tx-status ${signed.hash} --network ${opts.network ?? "sepolia"}`);

        io.print("Broadcasting with eth_sendRawTransaction…");
        outcome = await broadcastSignedTransfer(rpc, chain, signed, deps.sleep ? { sleep: deps.sleep } : {});
        printBroadcast(io, outcome, endpoint);

        if (outcome.status === "unknown") {
          const again = await io.ask('Re-send the SAME signed transaction? Same hash and nonce, so it cannot be paid twice. Type "yes" to re-send: ');
          if (again === "yes") {
            outcome = await broadcastSignedTransfer(rpc, chain, signed, deps.sleep ? { sleep: deps.sleep } : {});
            printBroadcast(io, outcome, endpoint);
          }
        }
      } finally {
        lease.release();
      }
      if (outcome.status === "rejected") return { ok: false };

      io.print(`Explorer: ${EXPLORER}/tx/${signed.hash}`);
      if (waitSeconds === 0) {
        io.print("Not waiting for confirmations (--wait 0). Broadcast is not confirmation: check with wallet tx-status.");
        return { ok: outcome.status !== "unknown" };
      }
      return track(io, rpc, chain, signed, outcome, waitSeconds, deps);
    });
  } finally {
    await wallet.close?.();
  }
}

async function track(
  io: OutputIO,
  rpc: RpcClient,
  chain: ChainConfig,
  signed: SignedTransfer,
  outcome: BroadcastOutcome,
  waitSeconds: number,
  deps: TxCommandDeps,
): Promise<CommandResult> {
  const required = chain.confirmations;
  io.print(`Waiting up to ${waitSeconds}s for ${required} confirmations…`);
  const tracked = trackInMemory(
    {
      chainId: chain.chainId,
      txHash: signed.hash,
      from: signed.from,
      to: signed.tx.to,
      value: signed.tx.value.toString(),
      data: signed.tx.data,
      nonce: String(signed.tx.nonce),
      maxFeePerGas: signed.tx.maxFeePerGas.toString(),
    },
    outcome.status === "unknown" ? "unknown" : "pending",
    (deps.now ?? Date.now)(),
  );
  const shownWarnings = new Set<string>();
  const result = await watchTransaction({ rpc, chain, now: deps.now }, tracked, {
    timeoutMs: waitSeconds * 1000,
    ...(deps.pollIntervalMs ? { pollIntervalMs: deps.pollIntervalMs } : {}),
    onChange: (status, o) => {
      io.print(describe(status, o, required));
      for (const w of status.warnings) {
        if (!shownWarnings.has(w)) io.print(`  WARNING: ${w}`);
        shownWarnings.add(w);
      }
    },
  });

  if (result.outcome === "included" || result.outcome === "confirmed" || result.outcome === "reverted") await printReceipt(io, rpc, signed.hash);
  if (result.timedOut && result.outcome !== "confirmed") {
    io.print(`Stopped waiting after ${waitSeconds}s; the transaction is ${result.outcome}, not confirmed yet. Check later: wallet tx-status ${signed.hash}`);
  }
  return { ok: result.outcome === "confirmed" || result.outcome === "included" || result.outcome === "pending" };
}

// ---- tx-status ----------------------------------------------------------------------------------

export async function runTxStatus(opts: { hash: string; network?: string }, io: OutputIO, deps: TxCommandDeps): Promise<CommandResult> {
  if (!/^0x[0-9a-fA-F]{64}$/.test(opts.hash)) throw new Error("Transaction hash must be 0x followed by 64 hex characters.");
  const chain = resolveNetwork(opts.network);
  const { endpoint, rpc } = await connect(chain, deps);
  return redacting(endpoint, async () => {
    await assertRpcChain(rpc, chain);
    const hash = opts.hash.toLowerCase();
    io.print(`${chain.name} (chain id ${chain.numericId}) via ${endpoint.display}`);
    io.print(`  Hash              ${hash}`);
    const tracked = await trackedFromHash(rpc, chain, hash, (deps.now ?? Date.now)());
    if (!tracked) {
      io.print("  Status            UNKNOWN: this RPC has no transaction with that hash (never broadcast, dropped, or not propagated yet).");
      return { ok: false };
    }
    const { status } = await statusNow({ rpc, chain, now: deps.now }, tracked);
    const outcome = outcomeOf(status);
    io.print(`  From              ${tracked.from}`);
    io.print(`  To                ${tracked.to}`);
    io.print(`  Value             ${eth(BigInt(tracked.value))}`);
    io.print(`  Nonce             ${tracked.nonce}`);
    io.print(`  ${describe(status, outcome, chain.confirmations)}`);
    if (status.blockNumber) {
      io.print(`  Block             ${status.blockNumber}`);
      io.print(`  Confirmations     ${status.confirmations} (confirmed at ${chain.confirmations})`);
      await printReceipt(io, rpc, hash);
    }
    for (const w of status.warnings) io.print(`  WARNING: ${w}`);
    io.print(`  Explorer          ${EXPLORER}/tx/${hash}`);
    return { ok: outcome !== "reverted" && outcome !== "replaced" && outcome !== "dropped" };
  });
}
