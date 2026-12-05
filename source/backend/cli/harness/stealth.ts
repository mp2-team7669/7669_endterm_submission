/**
 * ERC-5564 / ERC-6538 stealth addresses in the terminal harness (`pnpm harness stealth ...`).
 * Calls the wallet core's `wallet.stealth*` methods in `paws-storage` (no keys or PINs leave Rust).
 */
import { formatEther } from "viem";
import { Declined, readOnlyHistory, withPin } from "./actions";
import { EXIT, need, UsageError, type Args } from "./args";
import { clean, printTable } from "./render";
import { Sidecar } from "./sidecar";
import { openLocalData, type LocalData } from "./storage";
import { assertInteractive, Terminal } from "./terminal";

const EXPLORER_TX = "https://sepolia.etherscan.io/tx";
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

export const STEALTH_HELP = `ERC-5564 / ERC-6538 stealth addresses:
  pnpm harness stealth meta <w> [--json]                       Show this wallet's st:eth:0x... meta-address and registry status
  pnpm harness stealth register <w>                            Publish main's meta-address on ERC-6538 (PIN-approved)
  pnpm harness stealth lookup <0xaddress> [--json]             Read an address's registered meta-address from ERC-6538
  pnpm harness stealth scan <w> [--from-block N] [--json]      Scan ERC-5564 announcements with this wallet's viewing key
  pnpm harness stealth list <w> [--json]                       List found stealth addresses and their live ETH balances
  pnpm harness stealth sweep <w> --address 0x.. --to 0x.. [--link-ok]
                                                               Spend a found stealth address's full balance to --to
  pnpm harness pay <w> --stealth 0x..=<amount> [...]           Pay registered recipients at fresh one-time stealth addresses`;

export interface StealthDeps {
  core: Pick<LocalData, "call">;
  term: Pick<Terminal, "askHidden" | "confirm">;
  sc: Pick<Sidecar, "rpcReady">;
}

interface MetaView {
  meta: string;
  main: string;
  registered: boolean;
  registeredOther: boolean;
}

interface LookupView {
  address: string;
  meta: string | null;
}

interface ScanView {
  from: number;
  to: number;
  head: number;
  found: number;
  done: boolean;
}

interface ListRow {
  address: string;
  block: number;
  txHash: string;
  balanceWei: string;
  spent: boolean;
}

interface ListView {
  meta: string;
  nextBlock: number | null;
  found: ListRow[];
}

interface BroadcastReply {
  hash: string;
  status: string;
  valueWei?: string;
}

function walletArg(args: Args, usage: string): string {
  const w = args.pos[1];
  if (!w) throw new UsageError(`usage: ${usage}`);
  return w;
}

function addressArg(value: string, label: string): string {
  if (!ADDRESS.test(value)) throw new UsageError(`${label} must be a 0x address (40 hex characters)`);
  return value;
}

function printJsonOr(args: Args, value: unknown, print: () => void): void {
  if (args.b.has("--json")) console.log(JSON.stringify(value, null, 2));
  else print();
}

export async function runStealth(args: Args, deps: StealthDeps): Promise<number> {
  const sub = args.pos[0];
  if (!sub || sub === "help" || args.b.has("--help")) {
    console.log(STEALTH_HELP);
    return EXIT.ok;
  }

  const { core, term, sc } = deps;

  switch (sub) {
    case "meta": {
      const wallet = walletArg(args, "pnpm harness stealth meta <wallet>");
      await sc.rpcReady();
      const m = await core.call<MetaView>("wallet.stealthMeta", { wallet });
      printJsonOr(args, m, () =>
        printTable(`STEALTH META-ADDRESS (${wallet})`, [
          ["Main account", m.main],
          ["Meta-address", m.meta],
          ["ERC-6538 registry", m.registered ? "registered (matches this wallet)" : m.registeredOther ? "registered to a DIFFERENT meta-address" : "not registered yet"],
        ]),
      );
      return EXIT.ok;
    }

    case "lookup": {
      const address = addressArg(walletArg(args, "pnpm harness stealth lookup <0xaddress>"), "recipient");
      await sc.rpcReady();
      const res = await core.call<LookupView>("wallet.stealthLookup", { address });
      printJsonOr(args, res, () =>
        printTable(`ERC-6538 REGISTRY (${res.address})`, [["Meta-address", res.meta ?? "none registered"]]),
      );
      return EXIT.ok;
    }

    case "register": {
      const wallet = walletArg(args, "pnpm harness stealth register <wallet>");
      await sc.rpcReady();
      const m = await core.call<MetaView>("wallet.stealthMeta", { wallet });
      printTable(`REGISTER STEALTH META-ADDRESS (${wallet})`, [
        ["From (main)", m.main],
        ["Meta-address", m.meta],
        ["What becomes public", "publicly links your main account to this meta-address on ERC-6538 (payments to stealth addresses remain unlinked)"],
      ]);
      if (m.registered) {
        console.log("\nAlready registered on ERC-6538.");
        return EXIT.ok;
      }
      if (!(await term.confirm("Publish this registration transaction (capped by your policy fee cap and 0.002 ETH ceiling)?"))) {
        throw new Declined("cancelled: nothing was signed");
      }
      const { result: res } = await withPin(term as Terminal, "register stealth meta-address", (pin) => {
        console.log("Signing and broadcasting registration…");
        return core.call<BroadcastReply>("wallet.stealthRegister", { wallet, pin });
      });
      printTable("STEALTH REGISTRATION SENT", [
        ["Transaction", res.hash],
        ["Status", res.status],
        ["Explorer", `${EXPLORER_TX}/${res.hash}`],
      ]);
      return res.status === "reverted" || res.status === "rejected" ? EXIT.error : EXIT.ok;
    }

    case "scan": {
      const wallet = walletArg(args, "pnpm harness stealth scan <wallet> [--from-block N]");
      const rawBlock = args.v.get("--from-block");
      let fromBlock: number | undefined;
      if (rawBlock !== undefined) {
        const n = Number(rawBlock);
        if (!Number.isInteger(n) || n < 0) throw new UsageError("--from-block must be a non-negative integer");
        fromBlock = n;
      }
      await sc.rpcReady();
      const res = await core.call<ScanView>("wallet.stealthScan", {
        wallet,
        ...(fromBlock !== undefined ? { fromBlock } : {}),
      });
      printJsonOr(args, res, () =>
        printTable(`STEALTH SCAN (${wallet})`, [
          ["Blocks scanned", `${res.from} → ${res.to} (head ${res.head})`],
          ["New payments found", String(res.found)],
          ["Caught up to head", res.done ? "yes" : "no (run stealth scan again to continue)"],
        ]),
      );
      return EXIT.ok;
    }

    case "list": {
      const wallet = walletArg(args, "pnpm harness stealth list <wallet>");
      await sc.rpcReady();
      const res = await core.call<ListView>("wallet.stealthList", { wallet });
      printJsonOr(args, res, () => {
        const rows: [string, string][] = [
          ["Meta-address", res.meta],
          ["Scanned through", res.nextBlock !== null ? `block ${res.nextBlock - 1}` : "never scanned yet (run `pnpm harness stealth scan`)"],
          ...res.found.map((f, i): [string, string] => [
            `${i + 1}. ${f.address}`,
            `${formatEther(BigInt(f.balanceWei))} ETH  | block ${f.block} | ${f.spent ? "spent" : "unspent"} | ${f.txHash}`,
          ]),
        ];
        if (res.found.length === 0) rows.push(["Found payments", "none"]);
        printTable(`STEALTH PAYMENTS (${wallet})`, rows);
      });
      return EXIT.ok;
    }

    case "sweep": {
      const wallet = walletArg(args, "pnpm harness stealth sweep <wallet> --address 0x.. --to 0x.. [--link-ok]");
      const address = addressArg(need(args, "--address"), "--address");
      const to = addressArg(need(args, "--to"), "--to");
      const linkOk = args.b.has("--link-ok");
      await sc.rpcReady();
      printTable(`SWEEP STEALTH ADDRESS (${wallet})`, [
        ["From (stealth)", address],
        ["To", to],
        ["Amount", "full balance minus worst-case fee (capped by your policy fee cap)"],
        ...(linkOk ? [["Privacy notice", "if destination is one of your own accounts, sweeping links them publicly (--link-ok confirmed)"]] as [string, string][] : []),
      ]);
      const { result: res } = await withPin(term as Terminal, "sweep stealth address", (pin) => {
        console.log("Signing and broadcasting sweep…");
        return core.call<BroadcastReply>("wallet.stealthSweep", { wallet, address, to, pin, ...(linkOk ? { linkOk: true } : {}) });
      });
      printTable("STEALTH SWEEP SENT", [
        ["Transaction", res.hash],
        ["Status", res.status],
        ...(res.valueWei ? [["Value moved", `${formatEther(BigInt(res.valueWei))} ETH (${res.valueWei} wei)`] as [string, string]] : []),
        ["Explorer", `${EXPLORER_TX}/${res.hash}`],
      ]);
      return res.status === "reverted" || res.status === "rejected" ? EXIT.error : EXIT.ok;
    }

    default:
      throw new UsageError(`unknown stealth subcommand '${sub}' (use meta, register, lookup, scan, list, sweep, or help)`);
  }
}

export async function stealth(args: Args): Promise<number> {
  const sub = args.pos[0];
  if (!sub || sub === "help" || args.b.has("--help")) {
    console.log(STEALTH_HELP);
    return EXIT.ok;
  }
  assertInteractive();
  const sc = new Sidecar({ verbose: args.b.has("--verbose") });
  const term = new Terminal();
  let history: Awaited<ReturnType<typeof openLocalData>> | null = null;
  try {
    history = await openLocalData(term, args, readOnlyHistory);
    if (!history.wallet) throw new Declined("stealth commands need encrypted local data (run without --no-storage)");
    sc.useWalletCore(history.wallet);
    return await runStealth(args, { core: history.wallet, term, sc });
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
