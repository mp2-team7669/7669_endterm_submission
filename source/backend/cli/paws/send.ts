/**
 * Step 9 on the shared send pipeline (src/tx/send.ts, sign.ts, broadcast.ts):
 *
 *   PIN -> pick the wallet account -> prepareEthTransfer (checks + simulation, frozen)
 *       -> approval screen built from that frozen transaction -> "y"
 *       -> the wallet core signs (Rust, cli/walletCore.ts: device password if local data is locked,
 *          the PIN for this one signature, its spending policy) -> acceptSignedTransfer (every field
 *          re-verified here) -> broadcastSignedTransfer (once)
 *
 * From signing to broadcast it holds the account lease shared with the desktop app's manual sends
 * and scheduled payments (src/schedule/lease.ts), like `wallet send`, so two PAWS processes never
 * sign with the same nonce.
 *
 * The PIN is read from a hidden prompt on the terminal only, never from an argument or env var,
 * and only travels inside the signer function.
 */
import { createInterface } from "node:readline";
import { formatEther, formatGwei, type Address, type Hex } from "viem";
import { createRpcClient, type RpcClient } from "../../src/chain/rpc";
import type { ChainConfig } from "../../src/chain/config";
import { redactSecrets, resolveNetwork, resolveRpcEndpoint, SUPPORTED_NETWORKS, type RpcEndpoint } from "../../src/chain/endpoint";
import { EXPLORER } from "../../src/swap/network";
import { broadcastSignedTransfer } from "../../src/tx/broadcast";
import type { Transfer } from "../../src/tx/policy";
import { acquireLease, LeaseBusyError } from "../../src/schedule/lease";
import { prepareEthTransfer, type PreparedTransfer } from "../../src/tx/send";
import { acceptSignedTransfer } from "../../src/tx/sign";
import { openWalletCore } from "../walletCore";
import type { SigningReview_Serialize as SigningReview } from "../../src/platform/bindings";
import { signingReviewLines } from "../harness/render";
import { policyApprovalMessage, verifiedSigner, type PolicyFields } from "../../src/tx/approvals";
import type { SecurityConfig } from "../../src/security/switches";
import { transactionRoot } from "../../src/wallet/localPaths";
import { resolveAccount } from "../txCommands";
import { ApprovalDeclined, assertInteractive, requireApproval } from "./approve";
import { loadEnvLocal } from "./context";
import { readyCliTransport } from "../../server/rpcTransport";

export interface WalletChoice {
  wallet: string;
  /** Account number ("1", "2", ...) or address. Default "1". */
  account?: string;
  vault?: string;
}

export interface OpenedAccount {
  wallet: string;
  vault: string;
  from: Address;
  label: string;
  /** Reviews `prepared` in Rust and stores the bytes under `digest`. */
  reviewTransfer(prepared: PreparedTransfer): Promise<SigningReview>;
  /** The wallet core (Rust) signs `prepared` with the PIN typed for this account; returns the signed bytes. */
  signTransfer(prepared: PreparedTransfer, reviewedDigest?: string): Promise<Hex>;
  /** Every account address in this wallet. */
  accounts: string[];
  close(): Promise<void>;
  /** The transfer-policy approval (EIP-191) by `from`, signed by the wallet core. */
  signTransferPolicy(policy: PolicyFields): Promise<Hex>;
}

/** Hidden prompt on stderr (stdout carries the JSON result). */
export function promptHidden(question: string): Promise<string> {
  if (!process.stdin.isTTY || !process.stderr.isTTY) {
    throw new ApprovalDeclined("a PIN or password can only be typed in an interactive terminal (not piped or redirected)");
  }
  return new Promise((done) => {
    const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: true });
    (rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput = (s) => {
      if (s.includes(question)) process.stderr.write(s);
    };
    rl.question(question, (answer) => {
      rl.close();
      process.stderr.write("\n");
      done(answer);
    });
  });
}

/** Asks the wallet PIN once and returns one account of that wallet, able to sign through the wallet core. */
export async function openAccount(choice: WalletChoice): Promise<OpenedAccount> {
  const vault = choice.vault ?? transactionRoot();
  const pin = await promptHidden(`PIN for wallet '${choice.wallet}': `);
  const core = await openWalletCore(promptHidden);
  try {
    const accounts = await core.accounts(choice.wallet, pin);
    const account = resolveAccount(accounts, choice.account);
    const from = account.address as Address;
    return {
      wallet: choice.wallet,
      vault,
      from,
      label: `#${account.index + 1} ${account.name}`,
      accounts: accounts.map((a) => a.address),
      reviewTransfer: (prepared) => core.reviewTransfer!(choice.wallet, prepared),
      signTransfer: (prepared, reviewedDigest) => core.signTransfer(choice.wallet, pin, prepared, reviewedDigest),
      signTransferPolicy: (policy) => core.signTransferPolicy(choice.wallet, pin, from, policy),
      close: () => core.close(),
    };
  } catch (e) {
    await core.close();
    throw e;
  }
}

/**
 * The transfer policy must carry a valid signature by an account of the sending wallet. Without
 * it, limits edited in the config file could let the agent send more than the user allowed.
 */
export async function assertPolicySigned(policy: SecurityConfig["policy"], acct: OpenedAccount): Promise<void> {
  if (await verifiedSigner(policyApprovalMessage(policy), policy.approval, acct.accounts)) return;
  throw new Error(
    policy.approval
      ? "The transfer policy was changed after it was signed, or was signed by another wallet. Nothing was signed. " +
          `Review the limits, then sign them again: pnpm paws policy sign --wallet ${acct.wallet}`
      : `The transfer policy is not signed yet. Nothing was signed. Review the limits, then: pnpm paws policy sign --wallet ${acct.wallet}`,
  );
}

export interface Connection {
  chain: ChainConfig;
  rpc: RpcClient;
  endpoint: RpcEndpoint;
}

/**
 * RPC for the transfer's chain, through Tor once it is ready (remote RPC never goes direct).
 * SEPOLIA_RPC_URL comes from the environment or .env.local.
 */
export async function connect(transfer: Transfer): Promise<Connection> {
  const chain = resolveNetwork("sepolia");
  if (transfer.chainId !== chain.numericId) throw new Error(`Only Sepolia (chain ${chain.numericId}) can be sent on; the transfer says chain ${transfer.chainId}.`);
  const local = loadEnvLocal();
  const env = Object.fromEntries(Object.values(SUPPORTED_NETWORKS).map((n) => [n.rpcEnvVar, process.env[n.rpcEnvVar] ?? local[n.rpcEnvVar]]));
  const endpoint = resolveRpcEndpoint(chain, env);
  const transport = await readyCliTransport();
  return { chain, rpc: createRpcClient(endpoint.url, { fetch: transport.fetch }), endpoint };
}

/** Rethrows with the RPC URL (which may hold an API key) removed from the message. */
async function redacting<T>(c: Connection, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof Error) e.message = redactSecrets(e.message, c.endpoint.url);
    throw e;
  }
}

function prepare(c: Connection, from: Address, transfer: Transfer): Promise<PreparedTransfer> {
  if (transfer.data !== "0x") throw new Error("Only plain ETH transfers can be sent (no calldata).");
  return prepareEthTransfer({ rpc: c.rpc, chain: c.chain }, { from, to: transfer.to, amount: transfer.value });
}

/** Signs and (optionally) broadcasts an already-approved prepared transfer, under the account lease. */
async function signAndBroadcast(c: Connection, acct: OpenedAccount, prepared: PreparedTransfer, broadcast: boolean, reviewedDigest?: string) {
  let lease;
  try {
    lease = acquireLease(acct.vault, c.chain.chainId, acct.from, `paws-cli-${process.pid}`);
  } catch (e) {
    if (e instanceof LeaseBusyError) {
      throw new Error("The PAWS app is sending from this account right now (a manual send or a scheduled payment). Nothing was signed; try again shortly.");
    }
    throw e;
  }
  try {
    return await signAndBroadcastLeased(c, acct, prepared, broadcast, reviewedDigest);
  } finally {
    lease.release();
  }
}

async function signAndBroadcastLeased(c: Connection, acct: OpenedAccount, prepared: PreparedTransfer, broadcast: boolean, reviewedDigest?: string) {
  const signed = await acceptSignedTransfer(prepared, await acct.signTransfer(prepared, reviewedDigest));
  const base = {
    from: signed.from,
    to: signed.tx.to,
    valueEth: formatEther(signed.tx.value),
    nonce: signed.tx.nonce,
    approvalId: signed.approvalId,
    hash: signed.hash,
  };
  if (!broadcast) return { ...base, broadcast: "not sent (--no-broadcast)" as const, signedTx: signed.raw };
  const outcome = await broadcastSignedTransfer(c.rpc, c.chain, signed);
  return {
    ...base,
    broadcast: outcome.status,
    detail: outcome.detail,
    ...(outcome.error ? { rpcError: redactSecrets(outcome.error, c.endpoint.url) } : {}),
    explorerUrl: `${EXPLORER}/tx/${signed.hash}`,
    checkStatus: `pnpm --filter @paws/core wallet tx-status ${signed.hash}`,
  };
}

/** One-off send: prepare -> approval screen -> sign -> broadcast. */
export async function approveAndSend(
  choice: WalletChoice,
  transfer: Transfer,
  broadcast: boolean,
  policy: SecurityConfig["policy"],
  notes: string[] = [],
) {
  assertInteractive();
  const c = await connect(transfer);
  const acct = await openAccount(choice);
  try {
    await assertPolicySigned(policy, acct);
    return await redacting(c, async () => {
      process.stderr.write(`Preparing on ${c.chain.name} via ${c.endpoint.display}...\n`);
      const p = await prepare(c, acct.from, transfer);
      const clearReview = await acct.reviewTransfer(p);
      // Built from the frozen, simulated transaction, never from text the agent wrote.
      await requireApproval(broadcast ? "SIGN AND SEND TRANSACTION" : "SIGN TRANSACTION (will not be sent)", [
        ["Network", `${p.chain.name} (chain ${p.tx.chainId}) via ${c.endpoint.display}`],
        ["From", `${acct.label}  ${p.from}`],
        ["To", `${p.tx.to}  (plain account, no contract code)`],
        ["Amount", `${formatEther(p.tx.value)} ETH`],
        ["Balance", `${formatEther(p.balance)} ETH (block ${p.blockNumber})`],
        ["Nonce", String(p.tx.nonce)],
        ["Gas limit", `${p.tx.gas} (estimate ${p.gasEstimate})`],
        ["Max fee per gas", `${formatGwei(p.tx.maxFeePerGas)} gwei (priority ${formatGwei(p.tx.maxPriorityFeePerGas)} gwei)`],
        ["Estimated fee", `${formatEther(p.estimatedFee)} ETH`],
        ["Maximum total", `${formatEther(p.maxTotal)} ETH (amount + maximum fee)`],
        ["Approval ID", p.approvalId],
        ["Approve within", "2 minutes"],
        ...signingReviewLines(clearReview),
        ...p.warnings.map((w): [string, string] => ["WARNING", w]),
        ...notes.map((n): [string, string] => ["WARNING", n]),
      ]);
      if (!clearReview.signable) throw new ApprovalDeclined(clearReview.blockReasons[0] ?? "blocked by clear-signing review");
      process.stderr.write("Signing in the Rust wallet core...\n");
      return { stage: "sign", approved: true, ...(await signAndBroadcast(c, acct, p, broadcast, clearReview.digest)) };
    });
  } finally {
    await acct.close();
  }
}
