// Reproduction (A3): the Swap screen signs a fresh quote after the PIN, never the one the user approved.
//
// At 0f0de0c the PIN dialog shows "for at least X" from swap.quote (SwapFlow.tsx:101, :293). After the PIN,
// approveSwap() (features/actions/api.ts:154-185) calls swap.prepare again (twice when a token approval is needed)
// and signs whatever that new prepare returns. Nothing compares the new minimum output with X, so if the price moved
// while the PIN was typed, the user signs a swap with a far lower floor than the one they approved.
//
// How it works: it imports the checkout's own frontend code (features/actions/api.ts and what it imports) and drives
// it the way SwapFlow does. Only the Tauri transport is faked: window.__TAURI_INTERNALS__.invoke answers the Node
// bridge (backend_call) and the Rust commands with a scripted market. Every price asked for BEFORE the PIN dialog
// opens has minimum output 1000 USDC; the market then moves, and every FRESH quote or prepare after that has 100.
// A prepared swap keeps the quote it was prepared with (as backend/src/swap/execute.ts does: swap.sign and
// swap.simulate work on the stored prepared id). The fake records every prepare and which prepared id, minimum
// output and review digest each swap.sign call signs.
//   0f0de0c: quoteSwap() (shown in the dialog), then approveSwap() with the PIN.
//   newer:   reviewSwap() (prepared + reviewed before the PIN dialog), then signSwapStep() with the PIN; if it
//            returns a second review (after a token approval), that review is shown and signed with a second PIN.
// Two cases each: no token approval needed, and a token approval needed first.
// Vite build-time values are recreated in memory for the imported modules: CSS/asset imports load as empty
// modules, and import.meta.env is set as vite.config.ts defines it for the desktop build (VITE_PAWS_PHONE = "").
// No checkout file is changed. Offline: no network, no wallet, no RPC.
//
// Both commits at once: pnpm exec tsx <this file> [args]   (no --paws; from any PAWS checkout's frontend/; ../_both.mts)
// Usage (from the PAWS checkout's frontend/ folder):
//   pnpm exec tsx <this file> [--paws <PAWS checkout>]
// Exit: 1 = VULNERABLE (a swap was signed with a lower minimum output than the dialog showed, without a new review),
//       0 = not reproduced, 2 = could not run.
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { runBoth } from "../_both.mts";
// No --paws: run at the buggy commit AND current main in one go, and print one verdict (see ../_both.mts).
if (!process.argv.includes("--paws")) runBoth(import.meta.url, "frontend");

const argv = process.argv.slice(2);
const i = argv.indexOf("--paws");
const PAWS = resolve(i >= 0 && argv[i + 1] ? argv[i + 1]! : resolve(process.cwd(), ".."));
const F = PAWS + "/frontend/src/";
const out = (s: string) => process.stdout.write(s + "\n");
if (!existsSync(F + "features/actions/api.ts")) {
  out(`not a PAWS checkout with frontend/src/features/actions/api.ts: ${PAWS} (pass --paws <dir>)`);
  process.exit(2);
}

// ---- what Vite does at build time, in memory only
registerHooks({
  load(url, ctx, next) {
    if (/\.(css|svg|png|jpe?g|gif|webp|woff2?|mp3|wav|riv)(\?.*)?$/.test(url))
      return { format: "module", source: "export default new Proxy({}, { get: (_, k) => (typeof k === 'string' ? k : undefined) });", shortCircuit: true };
    const r = next(url, ctx);
    if (url.startsWith("file://" + F) && r.source && String(r.source).includes("import.meta.env"))
      return { ...r, source: 'import.meta.env = { MODE: "production", DEV: false, PROD: true, SSR: false, BASE_URL: "/", VITE_PAWS_PHONE: "" };\n' + String(r.source) };
    return r;
  },
});

// ---- the fake Tauri transport: a scripted market behind backend_call, Rust commands that just say ok
const FROM = "0x52908400098527886E0F7030069857D2E4169EE7";
const ROUTER = "0x3bFA4769FB09eefC5a80d6E87c3B9C650f7Ae48E";
const HIGH = { amountOut: "1010.0", minimumAmountOut: "1000.0" }; // what the dialog shows
const LOW = { amountOut: "101.0", minimumAmountOut: "100.0" }; // after the market moved
type Prepared = Record<string, any> & { id: string; quote: Record<string, any> };

let marketMoved = false;
let needsApprovalScenario = false;
let approvalOnChain = false;
let seq = 0;
const store = new Map<string, Prepared>();
const log: string[] = [];
const prepares: { id: string; min: string; afterPin: boolean }[] = [];
const signs: { id: string; step: string; min: string; digest?: string; pinGiven: boolean }[] = [];
const reviews: { id: string; step: string; min: string; digest: string }[] = [];
let pinPhase = false;

function freshQuote(req: Record<string, any>) {
  const p = marketMoved ? LOW : HIGH;
  const needsApproval = needsApprovalScenario && !approvalOnChain;
  const route = { name: "Uniswap V3", pathSymbols: [req.tokenIn, req.tokenOut], amountOut: p.amountOut, feePct: 0.3, estimatedGas: 150000, diffVsBestPct: 0 };
  return {
    tokenIn: { symbol: req.tokenIn }, tokenOut: { symbol: req.tokenOut }, amountIn: req.amountIn,
    amountOut: p.amountOut, minimumAmountOut: p.minimumAmountOut, minimumAmountOutRaw: String(Math.round(Number(p.minimumAmountOut) * 1e6)),
    slippageBps: req.slippageBps, price: p.amountOut, priceImpactPct: 0.1, best: route, routes: [route], savingsVsWorstPct: 0,
    allowance: { balance: "10", hasSufficientBalance: true, needsApproval },
  };
}

function bridge(method: string, p: Record<string, any>): unknown {
  switch (method) {
    case "wallet.unlock":
      return { name: p.name, kind: "mnemonic", accounts: [{ index: 0, name: "Account 1", address: FROM }] };
    case "swap.quote":
      return freshQuote(p);
    case "swap.prepare": {
      const quote = freshQuote(p);
      const needsApproval = quote.allowance.needsApproval;
      const prepared: Prepared = {
        id: `prep-${++seq}`, from: FROM, quote, valueUsd: 1000, needsApproval,
        approve: needsApproval ? { to: "0xUSDC", amountRaw: "1000000000000000000", spender: ROUTER } : null,
        swap: { to: ROUTER, value: "0" }, simulated: !needsApproval, simulationError: null, expiresAt: Date.now() + 120_000,
      };
      store.set(prepared.id, prepared);
      prepares.push({ id: prepared.id, min: quote.minimumAmountOut, afterPin: pinPhase });
      return prepared;
    }
    case "swap.simulate": {
      // As backend/src/swap/execute.ts simulatePreparedSwap: the stored prepared swap, same quote, now simulated.
      const s = store.get(p.id);
      if (!s) throw new Error("Unknown or already-completed swap. Get a new quote.");
      Object.assign(s, { approve: null, needsApproval: false, simulated: true, simulationError: null });
      return s;
    }
    case "swap.sign": {
      const s = store.get(p.id);
      if (!s) throw new Error("Unknown or already-completed swap. Get a new quote.");
      signs.push({ id: p.id, step: p.step, min: s.quote.minimumAmountOut, digest: p.digest, pinGiven: typeof p.pin === "string" });
      return { step: p.step, hash: `0x${String(signs.length).padStart(64, "a")}`, chainId: "eip155:11155111", nonce: String(signs.length), from: FROM };
    }
    case "swap.broadcast":
      if (p.step === "approve") approvalOnChain = true;
      return { step: p.step, hash: `0x${String(signs.length).padStart(64, "a")}`, status: "success", blockNumber: "1", blockHash: "0x" + "b".repeat(64), explorerUrl: "https://sepolia.etherscan.io/tx/x" };
    default:
      throw new Error(`fake bridge: method not scripted: ${method}`);
  }
}

function rust(cmd: string, a: Record<string, any>): unknown {
  switch (cmd) {
    case "storage_status":
      return { unlocked: true };
    case "review_swap_step": {
      const s = store.get(a.id);
      if (!s) throw new Error("unknown prepared id");
      // Rust decodes the prepared bytes; the digest stands for exactly that prepared step.
      const digest = `digest(${a.id},${a.step},min=${s.quote.minimumAmountOut})`;
      reviews.push({ id: a.id, step: a.step, min: s.quote.minimumAmountOut, digest });
      return { digest, kind: a.step === "approve" ? "swap_approve" : "swap", level: "routine", levelLabel: "Routine", osPrompt: "", sentence: { templateId: "swap", args: {}, text: `Swap for at least ${s.quote.minimumAmountOut}` }, rows: [], notes: [] };
    }
    case "track_transaction":
    case "update_tracked_transaction":
    case "save_transaction_details":
      return null;
    default:
      return null; // history details and other best-effort saves
  }
}

(globalThis as any).window = {
  __TAURI_INTERNALS__: {
    invoke: async (cmd: string, args: Record<string, any> = {}) => {
      if (cmd === "backend_call") {
        const params = JSON.parse(args.params ?? "{}");
        log.push(`backend_call ${args.method}`);
        return JSON.stringify(bridge(args.method, params));
      }
      log.push(cmd);
      return rust(cmd, args);
    },
  },
};
(globalThis as any).isTauri = true;

let api: Record<string, any>;
try {
  api = await import(F + "features/actions/api.ts");
} catch (e) {
  out(`could not import the checkout's features/actions/api.ts: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(2);
}
const oldApi = typeof api.approveSwap === "function";
const newApi = typeof api.reviewSwap === "function" && typeof api.signSwapStep === "function";
if (!oldApi && !newApi) {
  out("found neither approveSwap (0f0de0c) nor reviewSwap + signSwapStep (newer) in features/actions/api.ts");
  process.exit(2);
}

out(`PAWS checkout: ${PAWS}`);
out(`swap API: ${oldApi ? "approveSwap(walletId, from, req, pin) [prepares after the PIN]" : "reviewSwap() before the PIN dialog, signSwapStep() with the PIN"}`);
out(`market: minimum output ${HIGH.minimumAmountOut} USDC until the PIN dialog is open, ${LOW.minimumAmountOut} USDC for any fresh quote after\n`);

const WALLET = "main";
const PIN = "1234";
const req = { tokenIn: "ETH", tokenOut: "USDC", amountIn: "0.5", slippageBps: 50 };
let vulnerable = false;

for (const approval of [false, true]) {
  // reset the fake market
  marketMoved = false; needsApprovalScenario = approval; approvalOnChain = false; pinPhase = false;
  store.clear(); prepares.length = 0; signs.length = 0; reviews.length = 0; log.length = 0;
  out(`--- ${approval ? "token approval needed first" : "no token approval needed"}`);
  let shown: string;
  let shownDigest: string | undefined;
  let shownId: string | undefined;
  const steps: string[] = [];
  const shownAgain: string[] = [];
  try {
    if (oldApi) {
      const quote = await api.quoteSwap(req, FROM); // SwapFlow.tsx:81; the dialog caption uses quote.minimumAmountOut
      shown = quote.minimumAmountOut;
      out(`  PIN dialog shows: "for at least ${shown} USDC" (swap.quote)`);
      marketMoved = true; pinPhase = true;
      out(`  (market moves while the PIN is typed)`);
      await api.approveSwap(WALLET, FROM, req, PIN, (s: string) => steps.push(s));
    } else {
      if (typeof api.quoteSwap === "function") await api.quoteSwap(req, FROM); // the form's quote, as SwapFlow does
      const first = await api.reviewSwap(WALLET, FROM, req); // SwapFlow startReview(), before the PIN dialog opens
      shown = first.prepared.quote.minimumAmountOut;
      shownDigest = first.review.digest;
      shownId = first.prepared.id;
      out(`  PIN dialog shows: review of ${first.prepared.id} step "${first.step}", swap for at least ${shown} USDC`);
      marketMoved = true; pinPhase = true;
      out(`  (market moves while the PIN is typed)`);
      let r = await api.signSwapStep(WALLET, FROM, req, first, PIN, (s: string) => steps.push(s));
      while (r.kind === "next") {
        shownAgain.push(`${r.next.prepared.id} step "${r.next.step}" at least ${r.next.prepared.quote.minimumAmountOut} USDC`);
        out(`  dialog shows a second review before a second PIN: ${shownAgain.at(-1)}`);
        r = await api.signSwapStep(WALLET, FROM, req, r.next, PIN, (s: string) => steps.push(s));
      }
    }
  } catch (e) {
    out(`  stopped with an error: ${e instanceof Error ? e.message : String(e)}  -> nothing more signed`);
  }
  for (const p of prepares) out(`  swap.prepare -> ${p.id}, minimum ${p.min} USDC${p.afterPin ? "   [AFTER the PIN]" : ""}`);
  for (const s of signs) out(`  swap.sign    -> ${s.id} step ${s.step}, minimum ${s.min} USDC${s.digest ? `, digest ${s.digest}` : ", no review digest"}`);
  const swapSign = signs.find((s) => s.step === "swap");
  const preparesAfterPin = prepares.filter((p) => p.afterPin).length;
  if (!swapSign) {
    out(`  -> no swap signed`);
    continue;
  }
  const lower = Number(swapSign.min) < Number(shown!);
  const sameAsReviewed = shownId === undefined ? false : swapSign.id === shownId;
  out(`  fresh swap.prepare calls after the PIN: ${preparesAfterPin}`);
  out(`  signed swap: ${swapSign.id}, minimum ${swapSign.min} USDC; shown: ${shown!} USDC${shownId ? ` (${shownId})` : ""}`);
  if (shownDigest !== undefined) {
    const reviewedSwap = reviews.find((r) => r.id === swapSign.id && r.step === "swap");
    out(`  signed digest matches a review the user was shown: ${reviewedSwap && reviewedSwap.digest === swapSign.digest ? "yes" : "NO"}; same prepared id as the first review: ${sameAsReviewed ? "yes" : "no"}`);
  }
  const silentlyLower = lower && shownAgain.length === 0;
  out(`  -> ${silentlyLower ? `SIGNED BELOW THE APPROVED FLOOR (${swapSign.min} < ${shown!}), nothing re-shown` : lower ? "lower floor, but re-shown before the PIN that signed it" : "signed swap = the swap shown"}`);
  if (silentlyLower) vulnerable = true;
}

out(`\nRESULT: ${vulnerable ? "VULNERABLE: the swap signed after the PIN has a lower minimum output than the dialog showed" : "NOT REPRODUCED"}`);
process.exit(vulnerable ? 1 : 0);
