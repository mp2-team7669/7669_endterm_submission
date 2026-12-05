// @pipeline gift-links
/**
 * A gift request from chat (reply kind "gift", pipeline/harness/gifts.ts) in the terminal: whatever the message
 * didn't say is asked here, by code (the amount, protection, which gift, which of your accounts), and then the same
 * function `pnpm harness gift` runs does the operation (cli/harness/gift.ts → paws-storage → the Rust gift code). The
 * PIN is always asked last, at a hidden prompt, for that one operation; a "yes" here is never carried to another.
 */
import { isGiftAmount } from "../../src/pipeline/harness/gifts";
import type { GiftRequest } from "../../src/schemas/harness";
import { Declined } from "./actions";
import { claimGift, createGift, giftAmount, giftStatus, listGifts, shareGift, takeBackGift, type GiftDeps, type GiftView } from "./gift";
import { clean, printTable } from "./render";
import type { Terminal } from "./terminal";

export const GIFT_CHAT_TEXT = {
  bearer:
    "Unprotected gift: the link itself is the key. Anyone who sees it (a chat backup, a screenshot, a shared screen) can claim the gift before your friend does.",
  protectQuestion: "Protect the gift with a five-word code? The link alone then can't open it; you send the code another way.",
  takeBackRace:
    "Taking a gift back races the recipient: if they claim first, there is nothing left to take back; if you take it back first, their link opens an empty gift.",
} as const;

export type GiftChatDeps = GiftDeps & { term: Pick<Terminal, "ask" | "askHidden" | "confirm" | "showSecret"> };

/** The amount of a gift with none named: asked until it is a positive number of ETH, or Enter cancels. */
async function askAmount(term: GiftChatDeps["term"]): Promise<string> {
  for (;;) {
    const a = (await term.ask("Gift amount in ETH (Enter to cancel): "))?.trim();
    if (!a) throw new Declined("cancelled: no gift was created");
    if (isGiftAmount(a)) return a;
    console.log("Give a plain positive number of ETH, for example 0.01.");
  }
}

const row = (g: GiftView): [string, string] => [`#${g.index}`, `${giftAmount(g)} | ${g.address} | ${g.protected === null ? "code unknown" : g.protected ? "code-protected" : "plain"} | ${giftStatus(g.status)}`];

/** The gift the message named (checked against the wallet's list), or one picked from the waiting ones. */
async function pickGift(deps: GiftChatDeps, wallet: string, index: number | null, what: string): Promise<GiftView> {
  if (index !== null) {
    await deps.sc.rpcReady();
    const all = await deps.core.call<GiftView[]>("wallet.giftList", { wallet });
    const g = all.find((x) => x.index === index);
    if (!g) throw new Declined(`this wallet has no gift #${index} (see "show my gifts")`);
    return g;
  }
  await deps.sc.rpcReady();
  const waiting = (await deps.core.call<GiftView[]>("wallet.giftList", { wallet })).filter((g) => g.status === "funded" || g.status === "broadcast_unknown");
  if (!waiting.length) throw new Declined("this wallet has no unclaimed gifts");
  if (waiting.length === 1) return waiting[0]!;
  printTable(`UNCLAIMED GIFTS (${wallet})`, waiting.map(row));
  const a = (await deps.term.ask(`Which gift should I ${what}? Its number, e.g. ${waiting[0]!.index} (Enter to cancel): `))?.trim().replace(/^#/, "");
  const g = a ? waiting.find((x) => String(x.index) === a) : undefined;
  if (!g) throw new Declined(a ? `#${a} isn't one of these gifts` : "cancelled: nothing was done");
  return g;
}

/** One of the wallet's own accounts for a claim: the active one unless the user picks another. */
async function pickDestination(deps: GiftChatDeps, wallet: string, from: string): Promise<string> {
  const w = await deps.core.call<{ accounts: { index: number; name: string; address: string }[] }>("wallet.accounts", { name: wallet });
  if (w.accounts.length < 2) return from;
  printTable("CLAIM INTO (your accounts)", w.accounts.map((a) => [`${a.index + 1}${a.address === from ? " (active)" : ""}`, `${clean(a.name)} ${a.address}`]));
  const a = (await deps.term.ask("Account number to claim into (Enter for the active one): "))?.trim();
  if (!a) return from;
  const picked = w.accounts.find((x) => String(x.index + 1) === a);
  if (!picked) throw new Declined(`there is no account ${a} in this wallet`);
  return picked.address;
}

/**
 * Runs one gift request from chat. `ctx.from` is the session's active account; `ctx.wait` (default true) follows the
 * funding send until it is confirmed, as chat sends do unless --no-wait. Returns the harness exit code.
 */
export async function runGiftRequest(deps: GiftChatDeps, request: GiftRequest, ctx: { wallet: string; from: string; wait?: boolean }): Promise<number> {
  const { term } = deps;
  const { wallet, from } = ctx;
  switch (request.op) {
    case "create": {
      const amount = request.amount ?? (await askAmount(term));
      const protect = request.protect ?? (await term.confirm(GIFT_CHAT_TEXT.protectQuestion));
      printTable("GIFT", [
        ["Amount", `${amount} ETH`],
        ["Network", "Sepolia"],
        ["Protection", protect ? "five-word code (made in the wallet core when signed)" : "none: bearer link"],
        ["From", from],
        ["To", "a new one-time gift account (yours until claimed)"],
      ]);
      if (!protect) console.log(GIFT_CHAT_TEXT.bearer);
      return createGift(deps, { wallet, amount, protect, wait: ctx.wait ?? true, account: from });
    }
    case "list":
      return listGifts(deps, { wallet, filter: request.filter });
    case "share": {
      const g = await pickGift(deps, wallet, request.index, "share again");
      return shareGift(deps, { wallet, index: g.index });
    }
    case "claim":
      // The link and code are read at hidden prompts inside claimGift; the destination is one of this wallet's accounts.
      return claimGift(deps, { wallet, account: await pickDestination(deps, wallet, from) });
    case "take_back": {
      const g = await pickGift(deps, wallet, request.index, "take back");
      if (!["funded", "broadcast_unknown"].includes(g.status)) throw new Declined(`gift #${g.index} is ${giftStatus(g.status)}: there is nothing to take back`);
      const main = (await deps.core.call<{ accounts: { index: number; address: string }[] }>("wallet.accounts", { name: wallet })).accounts.find((a) => a.index === 0);
      if (!main) throw new Error("this wallet has no main account");
      printTable(`TAKE BACK GIFT #${g.index}`, [
        ["Gift account", g.address],
        ["Amount funded", giftAmount(g)],
        ["Status", giftStatus(g.status)],
        ["Goes to", `${main.address} (main account)`],
      ]);
      console.log(GIFT_CHAT_TEXT.takeBackRace);
      if (!(await term.confirm(`Take back gift #${g.index}?`))) throw new Declined("not taken back: nothing was signed");
      return takeBackGift(deps, { wallet, index: g.index });
    }
  }
}
