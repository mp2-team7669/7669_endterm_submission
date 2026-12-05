/**
 * ETH gift links in the terminal harness (`pnpm harness gift ...`).
 * Calls the wallet core's `wallet.gift*` and `wallet.signSend` (`gift`) methods in `paws-storage`
 * so keys, links, codes, and PINs stay off the CLI command line and terminal scrollback.
 */
import { formatEther } from "viem";
import type { SigningReview_Serialize as SigningReview } from "../../src/platform/bindings";
import { Declined, pickAccount, printOutcome, readOnlyHistory, watchSend, withPin, type Outcome } from "./actions";
import { EXIT, need, UsageError, type Args } from "./args";
import { clean, printSigningReview, printTable } from "./render";
import { Sidecar } from "./sidecar";
import { openLocalData, type LocalData, type Signed, type TxHistory } from "./storage";
import { assertInteractive, Terminal } from "./terminal";

const EXPLORER_TX = "https://sepolia.etherscan.io/tx";
const AMOUNT = /^(?:\d+\.?\d*|\.\d+)$/;
const MAX_CODE_TRIES = 3;

export const GIFT_HELP = `ETH gift links (one-time accounts, optional 5-word code):
  pnpm harness gift create <w> --amount <ETH> [--protect] [--account N|0x..] [--no-wait]
                                                               Fund a gift and show its link (and code if --protect)
  pnpm harness gift list <w> [--json]                          List sent and claimed gifts (syncs status on chain)
  pnpm harness gift share <w> --index N                        Re-issue the link (new code if protected) for sent gift #N
  pnpm harness gift claim <w> [--account N|0x..]               Paste a gift link (hidden), inspect on chain, and sweep
  pnpm harness gift take-back <w> --index N                    Sweep an unclaimed sent gift #N back into main`;

export interface GiftDeps {
  core: Pick<LocalData, "call">;
  term: Pick<Terminal, "askHidden" | "confirm" | "showSecret">;
  sc: Pick<Sidecar, "rpcReady" | "call">;
  history: TxHistory;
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

interface IssuedGift {
  index: number;
  address: string;
  protected: boolean;
  link: string;
  code?: string | null;
}

interface SignGiftReply {
  raw: string;
  gift: IssuedGift;
}

export interface GiftView {
  index: number;
  address: string;
  /** Null when unknown (a reserved index, or a gift rebuilt by restore recovery). */
  amountWei: string | null;
  protected: boolean | null;
  fundTxHash: string | null;
  status: string;
  createdAt: number;
  recovered?: boolean;
}

/** A gift's amount for display: unknown amounts (rebuilt by recovery, or never funded) are said, never guessed. */
export const giftAmount = (g: Pick<GiftView, "amountWei">): string => (g.amountWei === null ? "amount unknown" : `${formatEther(BigInt(g.amountWei))} ETH`);

/** What each gift status means, in words (goal 261202-gift-reliability). */
export const GIFT_STATUS: Record<string, string> = {
  reserved: "reserved (never funded)",
  funding_pending: "funding pending",
  funded: "funded, unclaimed",
  funding_failed: "funding failed (nothing was sent)",
  broadcast_unknown: "funding not confirmed yet",
  claimed: "claimed",
  taken_back: "taken back",
  unknown: "swept (claimed or taken back: unknown after a restore)",
};
export const giftStatus = (s: string): string => GIFT_STATUS[s] ?? s;

/**
 * The wallet's next gift address. While restore recovery is pending (or the next account turned out used), the wallet
 * core answers `gift.recheck`: the PIN then runs the check (gift accounts this wallet already used, read on chain;
 * nothing is sent), and the address is asked again.
 */
async function nextGiftAddress(core: Pick<LocalData, "call">, term: Pick<Terminal, "askHidden">, wallet: string): Promise<string> {
  try {
    return (await core.call<{ address: string }>("wallet.giftNextAddress", { wallet })).address;
  } catch (e) {
    if (!(e instanceof Error) || !e.message.startsWith("gift.recheck")) throw e;
  }
  console.log("Before this gift, PAWS checks the chain for gift accounts this wallet already used (none are reused). Nothing is sent.");
  const { result } = await withPin(term as Terminal, "check your earlier gifts", (pin) =>
    core.call<{ highWater: number; rebuilt: number; nextAddress: string }>("wallet.giftRecover", { wallet, pin }),
  );
  if (result.rebuilt) console.log(`Found ${result.rebuilt} earlier gift${result.rebuilt === 1 ? "" : "s"} on chain: see \`gift list\`.`);
  return (await core.call<{ address: string }>("wallet.giftNextAddress", { wallet })).address;
}

interface ClaimedGiftView {
  address: string;
  toAddress: string;
  amountWei: string;
  protected: boolean;
  claimTxHash: string;
  claimedAt: number;
}

interface ClaimView {
  address: string;
  balanceWei: string;
  empty: boolean;
  ownGift: boolean;
  resolvedStatus: string | null;
}

interface ClaimDone {
  hash: string;
  status: string;
}

function walletArg(args: Args, usage: string): string {
  const w = args.pos[1];
  if (!w) throw new UsageError(`usage: ${usage}`);
  return w;
}

function parseIndex(raw: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 0xffff_ffff) throw new UsageError("--index must be a non-negative integer");
  return n;
}

function describeClaimStatus(v: ClaimView): string {
  switch (v.resolvedStatus) {
    case "claimed_by_you":
      return "already claimed by you";
    case "claimed":
      return "already claimed";
    case "taken_back":
      return "taken back";
    case "swept":
      return "already swept";
    default:
      if (v.ownGift) return "your own sent gift (unclaimed)";
      return v.empty ? "empty (0 ETH)" : "unclaimed — ready to claim";
  }
}

async function showIssuedGift(term: Pick<Terminal, "showSecret">, gift: IssuedGift, amountEth?: string): Promise<void> {
  const heading = amountEth ? `Gift #${gift.index} (${gift.address}) — ${amountEth} ETH` : `Gift #${gift.index} (${gift.address})`;
  const lines = [
    heading,
    "Keep this private: anyone with the link (and code, if protected) can sweep the gift.",
    "",
    "Gift link:",
    gift.link,
  ];
  if (gift.code) lines.push("", "5-word unlock code (send separately from the link):", gift.code);
  await term.showSecret(lines, "Copy the gift link (and note the code, if any), then press Enter to clear the screen.");
}

async function unlockWithCode(core: Pick<LocalData, "call">, term: Pick<Terminal, "askHidden">, claimId: string): Promise<void> {
  for (let i = 1; i <= MAX_CODE_TRIES; i++) {
    const code = await term.askHidden("5-word gift code (hidden, Enter to cancel): ");
    if (!code || !code.trim()) throw new Declined("cancelled: nothing was claimed");
    try {
      await core.call("wallet.giftUnlockClaim", { claimId, code });
      return;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (!/That code doesn't open this gift\./i.test(msg)) throw e;
      console.log(i < MAX_CODE_TRIES ? "That code doesn't open this gift. Try again." : "That code doesn't open this gift.");
      await new Promise((r) => setTimeout(r, 1_000 * i));
    }
  }
  throw new Declined("three wrong gift codes: nothing was claimed");
}

/** `gift create`: fund the wallet's next gift account from `account`, then show the link once the broadcast isn't rejected. */
export async function createGift(deps: GiftDeps, opts: { wallet: string; amount: string; protect: boolean; wait: boolean; account?: string | undefined }): Promise<number> {
  const { core, term, sc, history } = deps;
  const { wallet, amount, protect, wait } = opts;
  if (!AMOUNT.test(amount) || Number(amount) <= 0) throw new UsageError("--amount must be a positive decimal number of ETH, e.g. 0.005");
  await history.ready();
  await sc.rpcReady();
  const from = await pickAccount(core, wallet, opts.account);
  const giftAddress = await nextGiftAddress(core, term, wallet);
  console.log("Preparing gift funding send (nothing is signed yet)…");
  const p = await sc.call<PreparedSend>("send.prepare", { wallet, from, to: giftAddress, amount });
  if (p.expiresAt < Date.now() + 3_000) throw new Declined("the fee estimate expired before approval: prepare it again and review the new numbers");
  const rev = await core.call<SigningReview>("wallet.reviewSend", { wallet, id: p.id, purpose: "send" });
  printTable('REVIEW: "Fund gift"', [
    ["From", from],
    ["To (next gift account)", p.to],
    ["Amount", `${p.amount} ETH`],
    ["Balance", `${p.balance} ETH`],
    ["Estimated fee", `${p.estimatedFee} ETH`],
    ["Maximum total", `${p.maxTotal} ETH`],
    ["Protection", protect ? "5-word code (generated in Rust when signed)" : "link only (anyone with the link can claim)"],
    ...p.warnings.map((w): [string, string] => ["WARNING", w]),
  ]);
  printSigningReview(rev);
  if (!rev.signable) throw new Declined(rev.blockReasons[0] ?? "blocked by clear-signing review");
  const { result: res } = await withPin(term as Terminal, protect ? "fund protected gift" : "fund gift", (pin) => {
    if (p.expiresAt < Date.now() + 3_000) throw new Declined("the fee estimate expired while waiting for the PIN: prepare it again");
    console.log("Signing funding transaction and issuing gift link…");
    return core.call<SignGiftReply>("wallet.signSend", { wallet, id: p.id, digest: rev.digest, pin, purpose: "send", gift: { protect } });
  });
  const signed = await sc.call<Signed>("internal.send.attachSigned", { id: p.id, wallet, raw: res.raw });
  await history.track("send", signed);
  console.log(`Saved to ${history.where}. Sending… ${signed.hash}`);
  const r = await sc.call<{ status: string; explorerUrl?: string; detail?: string; error?: string }>("send.broadcast", { id: p.id });
  const out: Outcome =
    r.status === "rejected"
      ? { hash: signed.hash, chainId: signed.chainId, state: "rejected", ...(r.explorerUrl ? { explorerUrl: r.explorerUrl } : {}), detail: r.error ?? r.detail ?? "" }
      : r.status === "unknown"
        ? { hash: signed.hash, chainId: signed.chainId, state: "unclear", ...(r.explorerUrl ? { explorerUrl: r.explorerUrl } : {}), detail: r.detail ?? "" }
        : { hash: signed.hash, chainId: signed.chainId, state: "pending", ...(r.explorerUrl ? { explorerUrl: r.explorerUrl } : {}) };
  if (out.state === "rejected") {
    await history.record(signed.chainId, { hash: signed.hash, status: "dropped" });
    printOutcome(out);
    return EXIT.error;
  }
  printOutcome(out);
  await showIssuedGift(term, res.gift, amount);
  console.log(`Gift #${res.gift.index} (${clean(res.gift.address)}) link shown and cleared from screen.`);
  if (out.state === "pending" && wait) {
    const finalState = await watchSend(sc as Sidecar, out.hash, history, out.chainId);
    return finalState === "reverted" ? EXIT.error : EXIT.ok;
  }
  return EXIT.ok;
}

/** `gift list`: the wallet's sent gifts (status synced on chain) and the gifts it claimed. */
export type GiftFilter = "all" | "sent" | "claimed" | "unclaimed";

export async function listGifts(deps: Pick<GiftDeps, "core" | "sc">, opts: { wallet: string; json?: boolean; filter?: GiftFilter }): Promise<number> {
  const { core, sc } = deps;
  const { wallet } = opts;
  await sc.rpcReady();
  const sent = await core.call<GiftView[]>("wallet.giftList", { wallet });
  const claimed = await core.call<ClaimedGiftView[]>("wallet.giftClaimedList", { wallet });
  if (opts.json) {
    console.log(JSON.stringify({ wallet, sent, claimed }, null, 2));
    return EXIT.ok;
  }
  // `filter` (chat): one part of the list, each row with its network and date. Without it: both tables as always.
  const filter = opts.filter;
  const shown = filter === "unclaimed" ? sent.filter((g) => g.status === "funded" || g.status === "broadcast_unknown") : sent;
  const extra = (createdAt: number) => (filter ? ` | Sepolia | ${new Date(createdAt).toISOString().slice(0, 10)}` : "");
  if (filter !== "claimed") {
    printTable(
      `${filter === "unclaimed" ? "UNCLAIMED " : ""}SENT GIFTS (${wallet})`,
      shown.length
        ? shown.map((g): [string, string] => [
            `#${g.index}  ${g.address}`,
            `${giftAmount(g)} | ${g.protected === null ? "code unknown" : g.protected ? "code-protected" : "plain"} | ${giftStatus(g.status)}${g.recovered ? " | found on chain after a restore" : ""}${extra(g.createdAt)}${g.fundTxHash ? ` | ${g.fundTxHash}` : ""}`,
          ])
        : [["Sent gifts", "none"]],
    );
  }
  if (filter === undefined || filter === "all" || filter === "claimed") {
    printTable(
      `CLAIMED GIFTS (${wallet})`,
      claimed.length
        ? claimed.map((c, i): [string, string] => [
            `${i + 1}. ${c.address}`,
            `${formatEther(BigInt(c.amountWei))} ETH -> ${c.toAddress} | ${c.protected ? "code-protected" : "plain"}${extra(c.claimedAt)} | ${c.claimTxHash}`,
          ])
        : [["Claimed gifts", "none"]],
    );
  }
  return EXIT.ok;
}

/** `gift share`: the PIN re-derives gift `index`'s key in Rust and re-issues its link (a new code if protected). */
export async function shareGift(deps: Pick<GiftDeps, "core" | "term">, opts: { wallet: string; index: number }): Promise<number> {
  const { core, term } = deps;
  const { wallet, index } = opts;
  const { result: gift } = await withPin(term as Terminal, `re-issue gift #${index} link`, (pin) =>
    core.call<IssuedGift>("wallet.giftShareAgain", { wallet, index, pin }),
  );
  await showIssuedGift(term, gift);
  console.log(`Gift #${gift.index} (${clean(gift.address)}) link shown and cleared from screen.`);
  return EXIT.ok;
}

/** `gift claim`: link (and code) at hidden prompts, the gift read from the chain, then a PIN sweeps it into one of the wallet's own accounts. */
export async function claimGift(deps: Pick<GiftDeps, "core" | "term" | "sc">, opts: { wallet: string; account?: string | undefined }): Promise<number> {
  const { core, term, sc } = deps;
  const { wallet } = opts;
  await sc.rpcReady();
  const link = await term.askHidden("Gift link (paws://gift/..., hidden, Enter to cancel): ");
  if (!link || !link.trim()) throw new Declined("cancelled: nothing was opened");
  const opened = await core.call<{ claimId: string; needsCode: boolean }>("wallet.giftOpenClaim", { link: link.trim() });
  if (opened.needsCode) await unlockWithCode(core, term, opened.claimId);
  const view = await core.call<ClaimView>("wallet.giftClaimView", { claimId: opened.claimId, wallet });
  printTable(`GIFT LINK (${wallet})`, [
    ["Gift address", view.address],
    ["Balance", `${formatEther(BigInt(view.balanceWei))} ETH (${view.balanceWei} wei)`],
    ["Status", describeClaimStatus(view)],
  ]);
  if (view.ownGift && !view.resolvedStatus && !view.empty) {
    console.log(`\nYou created this gift from '${clean(wallet)}'. Run: pnpm harness gift take-back ${wallet} --index <N>`);
    return EXIT.declined;
  }
  if (view.resolvedStatus || view.empty) {
    console.log("\nNothing to claim.");
    return EXIT.ok;
  }
  const to = await pickAccount(core, wallet, opts.account);
  printTable(`CLAIM GIFT (${wallet})`, [
    ["From (gift)", view.address],
    ["Into (your account)", to],
    ["Amount", `${formatEther(BigInt(view.balanceWei))} ETH minus sweep fee`],
  ]);
  const { result: done } = await withPin(term as Terminal, "claim gift", (pin) => {
    console.log("Signing and sweeping gift…");
    return core.call<ClaimDone>("wallet.giftClaim", { claimId: opened.claimId, wallet, to, pin });
  });
  printTable("GIFT CLAIMED", [
    ["Transaction", done.hash],
    ["Status", done.status],
    ["Claimed into", to],
    ["Explorer", `${EXPLORER_TX}/${done.hash}`],
  ]);
  return done.status === "reverted" || done.status === "rejected" ? EXIT.error : EXIT.ok;
}

/** `gift take-back`: a PIN sweeps unclaimed gift `index` back into the main account. */
export async function takeBackGift(deps: Pick<GiftDeps, "core" | "term" | "sc">, opts: { wallet: string; index: number }): Promise<number> {
  const { term, core, sc } = deps;
  const { wallet, index } = opts;
  await sc.rpcReady();
  printTable(`TAKE BACK GIFT (${wallet} #${index})`, [
    ["Destination", "Main account (derived in Rust)"],
    ["Amount", "full gift balance minus sweep fee"],
  ]);
  const { result: done } = await withPin(term as Terminal, `take back gift #${index}`, (pin) => {
    console.log("Signing and sweeping gift back to main…");
    return core.call<ClaimDone>("wallet.giftTakeBack", { wallet, index, pin });
  });
  printTable("GIFT TAKEN BACK", [
    ["Transaction", done.hash],
    ["Status", done.status],
    ["Explorer", `${EXPLORER_TX}/${done.hash}`],
  ]);
  return done.status === "reverted" || done.status === "rejected" ? EXIT.error : EXIT.ok;
}

export async function runGift(args: Args, deps: GiftDeps): Promise<number> {
  const sub = args.pos[0];
  if (!sub || sub === "help" || args.b.has("--help")) {
    console.log(GIFT_HELP);
    return EXIT.ok;
  }
  switch (sub) {
    case "create":
      return createGift(deps, {
        wallet: walletArg(args, "pnpm harness gift create <wallet> --amount <ETH> [--protect] [--account N|0x..] [--no-wait]"),
        amount: need(args, "--amount"),
        protect: args.b.has("--protect"),
        wait: !args.b.has("--no-wait"),
        account: args.v.get("--account"),
      });
    case "list":
      return listGifts(deps, { wallet: walletArg(args, "pnpm harness gift list <wallet> [--json]"), json: args.b.has("--json") });
    case "share": {
      const wallet = walletArg(args, "pnpm harness gift share <wallet> --index N");
      return shareGift(deps, { wallet, index: parseIndex(need(args, "--index")) });
    }
    case "claim":
      return claimGift(deps, { wallet: walletArg(args, "pnpm harness gift claim <wallet> [--account N|0x..]"), account: args.v.get("--account") });
    case "take-back": {
      const wallet = walletArg(args, "pnpm harness gift take-back <wallet> --index N");
      return takeBackGift(deps, { wallet, index: parseIndex(need(args, "--index")) });
    }
    default:
      throw new UsageError(`unknown gift subcommand '${sub}' (use create, list, share, claim, take-back, or help)`);
  }
}

export async function gift(args: Args): Promise<number> {
  const sub = args.pos[0];
  if (!sub || sub === "help" || args.b.has("--help")) {
    console.log(GIFT_HELP);
    return EXIT.ok;
  }
  assertInteractive();
  const sc = new Sidecar({ verbose: args.b.has("--verbose") });
  const term = new Terminal();
  let history: Awaited<ReturnType<typeof openLocalData>> | null = null;
  try {
    history = await openLocalData(term, args, readOnlyHistory);
    if (!history.wallet) throw new Declined("gift commands need encrypted local data (run without --no-storage)");
    sc.useWalletCore(history.wallet);
    return await runGift(args, { core: history.wallet, term, sc, history });
  } catch (e) {
    if (e instanceof Declined) {
      console.log(`Cancelled: ${clean(e.message)}`);
      return EXIT.declined;
    }
    throw e;
  } finally {
    term.close();
    history?.close();
    sc.stop();
  }
}
