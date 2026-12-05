// @pipeline payment-links
/**
 * A payment link in the terminal: the turn built an unsigned request (kind "payment_link": the active
 * account and the amount the user typed); here the user signs it with their PIN. The Rust wallet core
 * does the rest (frontend/src-tauri/src/payment_links.rs): a one-time receiving address, the request id
 * and times, the signature (message.sign's own code), and a v2 link sealed under a new five-word code.
 * Nothing is sent: signing a request moves no funds.
 */
import { spawnSync } from "node:child_process";
import type { HarnessResponse } from "../../src/schemas/harness";
import { approveWithPin, Declined } from "./actions";
import { clean, printTable } from "./render";
import type { LocalData } from "./storage";
import type { Terminal } from "./terminal";

/** What Rust returns (`CreatedPaymentRequest` in payment_links.rs). `code` is shown once and stored nowhere. */
export interface CreatedPaymentRequest {
  link: string;
  code: string;
  requestId: string;
  requester: string;
  receiving: string;
  amount: string;
  amountWei: string;
  createdAt: number;
  expiresAt: number;
}

type PaymentLinkResponse = Extract<HarnessResponse, { kind: "payment_link" }>;

/** Copies with the system's clipboard tool, if there is one. */
function copyToClipboard(text: string): boolean {
  const tools: [string, string[]][] =
    process.platform === "darwin" ? [["pbcopy", []]] : process.platform === "win32" ? [["clip", []]] : [["wl-copy", []], ["xclip", ["-selection", "clipboard"]], ["xsel", ["--clipboard", "--input"]]];
  return tools.some(([cmd, args]) => spawnSync(cmd, args, { input: text, stdio: ["pipe", "ignore", "ignore"] }).status === 0);
}

const when = (secs: number) => new Date(secs * 1000).toISOString().replace(".000Z", "Z");

/**
 * PIN → Rust makes a v2 request (a one-time receiving address, signed, sealed under a new five-word code)
 * → the link and the code, printed apart: the payer needs both, and they should travel separately.
 */
export async function signPaymentLink(walletCore: Pick<LocalData, "call">, term: Terminal, r: PaymentLinkResponse, wallet: string): Promise<void> {
  try {
    const pin = await approveWithPin(walletCore, term, wallet, "sign this payment request (nothing is sent)");
    const made = await walletCore.call<CreatedPaymentRequest>("paymentRequest.create", { wallet, pin, address: r.request.recipient, amount: r.request.amount });
    if (made.requester.toLowerCase() !== r.request.recipient.toLowerCase() || made.amount !== r.request.amount) {
      throw new Error("the signed request didn't match the one shown, so it was discarded");
    }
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
    console.log("     Send the link and the code to the payer separately (for example the link by chat, the code by phone).");
    console.log("     The code is shown only now. Track the request with: pnpm harness pay-request status " + made.requestId);
    if (await term.confirm("     Copy the link (not the code) to the clipboard?")) {
      console.log(copyToClipboard(made.link) ? "     Copied." : "     No clipboard tool found: copy the link from above.");
    }
  } catch (e) {
    console.log(e instanceof Declined ? `Cancelled: ${clean(e.message)}` : `Not created: ${clean(e instanceof Error ? e.message : String(e))}`);
  }
}
