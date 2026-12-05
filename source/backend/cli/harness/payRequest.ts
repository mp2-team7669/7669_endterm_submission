// @pipeline payment-links
/**
 * `pnpm harness pay-request …`: payment links v2 from the terminal, on the same Rust as the app
 * (frontend/src-tauri/src/payment_links.rs through the paws-storage helper). Node never sees a key or
 * a decrypted request it didn't get back from Rust, and makes no cryptographic decision.
 *
 * Paying a request is an ordinary send: `send.prepare` to the request's receiving address, Rust's
 * clear-signing review told the recipient and amount the request names (any difference blocks it),
 * your PIN, the reviewed digest. The request's signature authorizes nothing.
 */
import type { ReviewExpectation_Deserialize as ReviewExpectation } from "../../src/platform/bindings";
import { approveWithPin, Declined, printOutcome, signAndSend, watchSend, type Outcome } from "./actions";
import { UsageError } from "./args";
import type { CreatedPaymentRequest } from "./paymentLink";
import { clean, printTable } from "./render";
import type { Sidecar } from "./sidecar";
import type { LocalData, TxHistory } from "./storage";
import type { Terminal } from "./terminal";

export const PAY_REQUEST_HELP = `Payment links v2 (encrypted; the payer needs the link AND its five-word code, sent separately)

  pnpm harness pay-request create <wallet> --amount <ETH> [--in 24h|90m|7d] [--account 0x..]
                                       Your PIN signs a request paid to an address made for it alone
  pnpm harness pay-request open <link>                     Check a link (asks for its code); pays nothing
  pnpm harness pay-request pay <wallet> <link> [--account 0x..] [--no-wait]
                                       Check, review, your PIN, send: an ordinary send to the request's address
  pnpm harness pay-request status <request id>             Paid only when confirmed transfers to its address add up
  pnpm harness pay-request list | cancel <request id>
  pnpm harness pay-request queue add <link> | list | take | dismiss <id>
                                       The incoming-link queue (the terminal's stand-in for the OS handing over a link)

Requests are Sepolia ETH only, up to 1 ETH, valid 24 h by default (at most 7 days). Status needs the
incoming-payment monitor: run \`pnpm harness schedule run\` (or the app) to follow the chain.`;

/** What Rust returns from `paymentRequest.open` (`OpenedPaymentRequest`). */
export interface OpenedRequest {
  version: 1 | 2;
  encrypted: boolean;
  requestId: string;
  chainId: number;
  network: string;
  asset: string;
  requester: string;
  requesterContact: string | null;
  receiving: string;
  amount: string;
  amountWei: string;
  createdAt: number;
  expiresAt: number | null;
  payer: string | null;
  warnings: string[];
  replayBefore: { state: string; txHash: string | null } | null;
}

interface RequestStatus {
  requestId: string;
  status: "open" | "confirming" | "partial" | "paid" | "expired" | "cancelled";
  amountWei: string;
  receivedWei: string;
  overpaid: boolean;
  receiving: string;
  expiresAt: number;
  payments: { txHash: string; from: string; amountWei: string; confirmed: boolean }[];
}

const WARNINGS: Record<string, string> = {
  v1_unencrypted: "This is an old (v1) link: it isn't encrypted, so anyone who saw it could read it.",
  unknown_requester: "The requester isn't one of your saved contacts. A valid signature proves who asked, not that you know them.",
  seen_before: "You opened this request before.",
  payment_in_progress: "You already started paying this request.",
  already_paid: "You already paid this request.",
  payer_restricted: "This request names the only account that may pay it.",
};

const when = (secs: number) => new Date(secs * 1000).toISOString().replace(".000Z", "Z");

/** "24h", "90m", "7d" → seconds (Rust enforces the 7-day limit). */
export function parseValidity(text: string | undefined): number | undefined {
  if (text === undefined) return undefined;
  const m = /^(\d{1,4})([mhd])$/.exec(text.trim());
  if (!m) throw new UsageError("--in takes a duration like 90m, 24h or 7d");
  return Number(m[1]) * { m: 60, h: 3600, d: 86_400 }[m[2] as "m" | "h" | "d"];
}

/** Opens a link in Rust: v2 asks for its code (hidden, never an argument); v1 needs none. */
export async function openRequest(core: Pick<LocalData, "call">, term: Terminal, link: string): Promise<OpenedRequest> {
  const params: Record<string, string> = { link: link.trim() };
  if (link.trim().startsWith("paws://pay/v2/")) {
    const code = await term.askHidden("Five-word code (not shown): ");
    if (!code?.trim()) throw new Declined("no code given");
    params.code = code;
  }
  return core.call<OpenedRequest>("paymentRequest.open", params);
}

export function printOpened(o: OpenedRequest): void {
  printTable(`PAYMENT REQUEST (v${o.version}${o.encrypted ? ", encrypted" : ", NOT encrypted"}; checked by the wallet core, nothing paid)`, [
    ["Amount", `${o.amount} ${o.asset} (${o.amountWei} wei)`],
    ["Network", `${o.network} (chain id ${o.chainId})`],
    ["Requested by", o.requesterContact ? `${o.requesterContact} (saved contact) ${o.requester}` : o.requester],
    ["Pay to", o.receiving],
    ["Expires", o.expiresAt ? when(o.expiresAt) : "never (v1)"],
    ...(o.payer ? [["Only payable by", o.payer] as [string, string]] : []),
    ["Request ID", o.requestId],
    ...o.warnings.map((w): [string, string] => ["WARNING", WARNINGS[w] ?? w]),
  ]);
}

export async function createRequest(core: Pick<LocalData, "call">, term: Terminal, wallet: string, from: string, amount: string, validitySecs: number | undefined): Promise<CreatedPaymentRequest> {
  const pin = await approveWithPin(core, term, wallet, "sign this payment request (nothing is sent)");
  const made = await core.call<CreatedPaymentRequest>("paymentRequest.create", { wallet, pin, address: from, amount, ...(validitySecs ? { validitySecs } : {}) });
  printTable("PAYMENT LINK (signed by you; nothing was sent)", [
    ["Amount", `${made.amount} ETH (${made.amountWei} wei)`],
    ["Network", "Sepolia (chain id 11155111)"],
    ["Requested by", made.requester],
    ["Pays into", `${made.receiving} (an address for this request only)`],
    ["Expires", when(made.expiresAt)],
    ["Request ID", made.requestId],
  ]);
  console.log(`\n${clean(made.link)}\n`);
  console.log(`     Code: ${clean(made.code)}`);
  console.log("     Send the link and the code separately. The code is shown only now.");
  return made;
}

/** The expectation Rust's review must find in the transaction's bytes, from the checked request only. */
export function requestExpectation(o: OpenedRequest): ReviewExpectation {
  const source = `payment request ${o.requestId.slice(0, 8)}… signed by ${o.requester}`;
  return {
    requestText: null,
    recipient: { value: o.receiving, source },
    amount: { value: o.amount, source },
    token: { value: "ETH", source },
    tokenOut: null,
    quotedOut: null,
    expectedSpender: null,
  };
}

interface PreparedSend {
  id: string;
  expiresAt: number;
  to: string;
  amount: string;
  balance: string;
  estimatedFee: string;
  maxTotal: string;
  warnings: string[];
}

/** Check → explicit yes → prepare → Rust review against the request → PIN → send. Records each step. */
export async function payRequest(sc: Sidecar, term: Terminal, wallet: string, from: string, history: TxHistory, core: Pick<LocalData, "call">, link: string, wait: boolean): Promise<Outcome> {
  const o = await openRequest(core, term, link);
  printOpened(o);
  if (o.payer && o.payer.toLowerCase() !== from.toLowerCase()) throw new Declined("this request is for another account to pay");
  if (o.receiving.toLowerCase() === from.toLowerCase()) throw new Declined("this is your own request");
  if (o.warnings.includes("already_paid") || o.warnings.includes("payment_in_progress")) {
    if ((await term.ask('     Type "pay again" to pay this request a second time: '))?.trim() !== "pay again") throw new Declined("not paid twice");
  }
  if (!(await term.confirm(`     Pay ${o.amount} ETH to ${o.receiving}?`))) throw new Declined("not paid");
  const mark = (state: string, txHash?: string) =>
    core.call("paymentReplay.advance", { requester: o.requester, requestId: o.requestId, state, ...(txHash ? { txHash } : {}) }).catch(() => undefined);

  console.log("Preparing (nothing is signed yet)…");
  const p = await sc.call<PreparedSend>("send.prepare", { wallet, from, to: o.receiving, amount: o.amount });
  if (p.to.toLowerCase() !== o.receiving.toLowerCase() || p.amount !== o.amount) throw new Declined("the prepared transaction doesn't match the request");
  await mark("payment_prepared");
  printTable('REVIEW: "Sign and send"', [
    ["From", from],
    ["To", p.to],
    ["Amount", `${p.amount} ETH`],
    ["Estimated fee", `${p.estimatedFee} ETH`],
    ["Maximum total", `${p.maxTotal} ETH`],
    ...p.warnings.map((w): [string, string] => ["WARNING", w]),
  ]);
  const out = await signAndSend(sc, term, wallet, p, history, requestExpectation(o));
  printOutcome(out);
  if (out.state !== "pending") {
    await mark("failed", out.hash);
    return out;
  }
  await mark("submitted", out.hash);
  if (!wait) return out;
  const final = await watchSend(sc, out.hash, history, out.chainId);
  if (final === "confirmed") await mark("confirmed", out.hash);
  else if (final === "reverted") await mark("failed", out.hash);
  return { ...out, state: final };
}

export async function printStatus(core: Pick<LocalData, "call">, requestId: string): Promise<void> {
  const s = await core.call<RequestStatus>("paymentRequest.status", { requestId });
  printStatusRow(s);
}

function printStatusRow(s: RequestStatus): void {
  printTable(`REQUEST ${s.requestId}: ${s.status.toUpperCase()}${s.overpaid ? " (more than asked)" : ""}`, [
    ["Asked", `${s.amountWei} wei`],
    ["Received (confirmed)", `${s.receivedWei} wei`],
    ["Address", s.receiving],
    ["Expires", when(s.expiresAt)],
    ...s.payments.map((p): [string, string] => [p.confirmed ? "Payment" : "Pending", `${p.amountWei} wei from ${p.from} in ${p.txHash}`]),
  ]);
}

export async function listRequests(core: Pick<LocalData, "call">): Promise<void> {
  const all = await core.call<RequestStatus[]>("paymentRequest.list", {});
  if (!all.length) console.log("No payment requests yet.");
  for (const s of all) printStatusRow(s);
}

export async function queue(core: Pick<LocalData, "call">, sub: string | undefined, arg: string | undefined): Promise<void> {
  switch (sub) {
    case "add": {
      if (!arg) throw new UsageError("queue add <link>");
      const id = await core.call<number | null>("paymentLinks.enqueue", { link: arg });
      console.log(id === null ? "Already in the queue (or dealt with before): not added again." : `Queued as #${id}.`);
      return;
    }
    case "list": {
      const links = await core.call<{ id: number; link: string; receivedAt: number }[]>("paymentLinks.pending", {});
      if (!links.length) console.log("No links waiting.");
      for (const l of links) console.log(`#${l.id}  ${new Date(l.receivedAt).toISOString()}  ${clean(l.link.slice(0, 40))}…`);
      return;
    }
    case "take": {
      const link = await core.call<string | null>("paymentLinks.take", {});
      console.log(link ? clean(link) : "No links waiting.");
      return;
    }
    case "dismiss": {
      const id = Number(arg);
      if (!Number.isInteger(id)) throw new UsageError("queue dismiss <id>");
      console.log((await core.call<boolean>("paymentLinks.settle", { id, dismissed: true })) ? "Dismissed." : "That link wasn't waiting.");
      return;
    }
    default:
      throw new UsageError("queue add <link> | list | take | dismiss <id>");
  }
}
