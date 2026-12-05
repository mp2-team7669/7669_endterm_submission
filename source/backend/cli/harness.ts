/**
 * pnpm harness: test the PAWS harness pipeline and the wallet actions from the terminal, on the same
 * sidecar the app uses. For the security team. See docs/harness-cli.md.
 */
import { join } from "node:path";
import { fallbackNote, type HarnessResponse, type LlmStatus } from "../src/schemas/harness";
import { pipelineOptions, SWITCHES, switchModes, type SecurityConfig } from "../src/security/switches";
import { appendPrivate, Declined, pickAccount, readOnlyHistory, unlockWallet } from "./harness/actions";
import { ablation, addToSummary, EXIT, need, newSummary, parseArgs, readBatch, UsageError, type Args } from "./harness/args";
import { captureTransport } from "./harness/llm";
import { manualPay, manualSend, manualUnbatch, manualSwap, printQuote, transactionStatus, swapRequest as checkSwap } from "./harness/manual";
import { gift } from "./harness/gift";
import { stealth } from "./harness/stealth";
import { zkapi } from "./harness/zkapi";
import { createRequest, listRequests, PAY_REQUEST_HELP, parseValidity, payRequest, printOpened, printStatus, openRequest, queue } from "./harness/payRequest";
import { sidecarPlatform } from "./harness/platform";
import { clean, printResponse, printTable } from "./harness/render";
import { modelState, printModels, pullDocreader, pullSecurityModel, pullTranslator, pullWhisper, runConfig, SECURITY_MODELS } from "./harness/models";
import { captureVoice, describe as describeTranscript, languageProblem, reviewBlock, reviewTranscript, transcribeFile } from "./harness/voice";
import { voiceConfig } from "../src/speech/config";
import { attest } from "./harness/attest";
import { schedule } from "./harness/schedule";
import { remind } from "./harness/remind";
import { askTokens, tokensCmd } from "./harness/tokens";
import { runSession } from "./harness/session";
import { pipeline, printSwitches, printWarm } from "./harness/setup";
import { Sidecar } from "./harness/sidecar";
import { unlockLocalData, BUILD_COMMAND, LocalData, openLocalData, profilesDir, storageBinary, type TxHistory } from "./harness/storage";
import { assertInteractive, Terminal } from "./harness/terminal";
import { existsSync } from "node:fs";
import { MODELS_DIR, REPO_ROOT } from "./paws/context";


const HELP = `PAWS harness CLI: the full pipeline and the wallet actions, on the app's own sidecar

The app, in one terminal session
  pnpm harness start                                    Create / import / open a wallet (PIN), add and switch
                                                        accounts, send and swap by hand, or talk to the agent.
                                                        /help inside lists the commands.
  pnpm harness chat --wallet <w> [--account N|0x..|agent]  The same session, opening wallet <w> straight away.

Pipeline (Prompt Guard → intent → checks → NEAR AI over Tor → plan/output checks → alignment → decider)
  pnpm harness ask "<prompt>" [--wallet <w>] [--json]  One prompt, full result. Never signs.
  pnpm harness batch <prompts.txt|.jsonl> [--out f]    Many prompts (one per line; .jsonl: {"prompt","session"}),
                                                        a JSON result per line + a summary. Never signs.
  pnpm harness inspect "<prompt>" [--wallet <w>]        What would leave the device: intent, route and the
                                                        exact masked LLM request. No LLM call.

Wallet actions (the app's Send / Swap buttons)
  pnpm harness send <w> --to 0x.. --amount <ETH> [--account N|0x..] [--no-wait]
  pnpm harness pay <w> [--stealth] 0x..=<amount>[:TOKEN] 0x..=<n>%[:TOKEN] ... [--no-wait]
                                                        Several payments in one transaction, all or nothing, in
                                                        this order; n% = that share of what's left at that point.
                                                        With --stealth, looks up ERC-6538 meta-addresses and pays
                                                        fresh one-time stealth addresses + ERC-5564 announcements.
                                                        From the wallet's agent account (PAWS derives it from
                                                        your one secret); main never delegates. Short? Top it
                                                        up from main with send, then pay
  pnpm harness zkapi <status|deposit|close|escape|finish>
                                                        The zkAPI note that pays the Routstr node (\`zkapi help\`)
  pnpm harness stealth <meta|register|lookup|scan|list|sweep>
                                                        ERC-5564 / ERC-6538 stealth addresses (\`stealth help\`)
  pnpm harness gift <create|list|share|claim|take-back> ETH gift links (\`gift help\`)
  pnpm harness unbatch <w> [--account ..] [--no-wait]   Undo an account's batch upgrade (EIP-7702): a plain
                                                        account again
  pnpm harness swap <w> --from ETH --to USDC --amount <n> [--slippage-bps 50] [--account ..]
  pnpm harness swap <w> --account agent --from USDC --to ETH|WETH --amount <n>
  pnpm harness quote --from ETH --to USDC --amount <n>
  pnpm harness balance <w|0x..> [--account ..]
  pnpm harness tx <hash>
  pnpm harness status [--fake-llm]                     Network, emergency stop, local models, Tor + attestation
  pnpm harness attest pins [--json]                    Live NEAR measurements vs attestation.pins (review aid; no prompt)
  pnpm harness config [ablation flags]                  Effective switches and pipeline options
  pnpm harness models [pull judge|guard|all]            Local models (Prompt Guard, alignment judge; for /voice:
  pnpm harness models pull whisper|translator           Whisper Base, Spanish translator): show or download (asks first)
  pnpm harness models pull docreader                    PDFium + OCRia-nano-1 for PDF invoices in chat (asks first)

Voice input, English and Spanish (Whisper Base via whisper.cpp, on this computer; nothing is uploaded). Spanish is
translated to English on this computer (Opus-MT); you review your own words, PAWS receives the checked English.
  /voice in start / chat                                Speak, review the transcript, then Send / Edit / Record again /
                                                        Cancel. Sent text takes the same pipeline as typed text.
  pnpm harness voice [--file <audio>] [--json]          Try it alone (microphone, or an audio file); sends nothing
  Setup once: brew install whisper-cpp ffmpeg && pnpm harness models pull whisper (141 MiB)
              and for Spanish: pnpm harness models pull translator (431 MiB)

Payment links v2 (encrypted; link and five-word code travel separately; \`pnpm harness pay-request help\`)
  pnpm harness pay-request create <wallet> --amount <ETH> | open <link> | pay <wallet> <link> | status <id> | list

Scheduled payments (the app's own scheduler; \`pnpm harness schedule help\` for the options)
  pnpm harness schedule create --wallet <w> --to 0x.. --amount <ETH> --in 10m   Preview, typed "schedule",
                                                        then your PIN: AUTOMATIC payments when due
  pnpm harness schedule list | show <id> | cancel <id> | status
  pnpm harness schedule run                             The scheduler in this terminal, until Ctrl+C

Personal reminders (text only, local and encrypted; never a payment; \`pnpm harness remind help\`)
  pnpm harness remind "Remind me tomorrow at 8 AM to submit my assignment"   list | show | edit | cancel | snooze ...
  pnpm harness remind service install|status|logs       Run the reminder service at login (launchd / systemd --user / Task Scheduler)

Followed tokens (notification watchlist + muted unlisted tokens; \`pnpm harness tokens help\`)
  pnpm harness tokens list | add <0x...> | remove <0x...|SYM> | muted | ignore <0x...>

Ablation (start, chat, ask, batch, inspect, config)
  --off a,b  --monitor a,b  --on a,b    switches: ${SWITCHES.join(", ")}
  --no-fast-path                        every read goes to the LLM instead of being answered from code
  --alignment-scope always|tools_or_action
  --max-repairs N                       format repairs before asking the user (default 2)
  PAWS_SECURITY="a=off" and --config <file> work as in pnpm paws.
  Always on, not switches: secret scrubbing, masking, the PIN approval, the transfer policy,
  draft-vs-proposal matching, Tor for the LLM.

LLM (start, chat, ask, batch)
  Real NEAR AI over Tor by default. It spends credits: --max-llm-calls N caps the run (default 50).
  --fake-llm   a free offline stand-in (proposes sends/swaps from the masked intent) for dry runs.

Local models: start/chat ask before the session when a stage is on but its model is missing:
  download it, turn the stage off for this run, or carry on with it skipped (fail open, reported).
  To skip the question: --off prompt_guard_input,prompt_guard_tool_output,alignment_check

Other: --audit (every stage of each turn), --verbose (sidecar logs).
Local data: start, chat, send and swap open the app's encrypted local data (SQLCipher) with your device
  password first, like the app; every signed transaction is saved there before broadcast, and nothing
  is signed while it is locked. The helper is built once: ${BUILD_COMMAND} (frontend/src-tauri).
  --no-storage   read-only testing without a wallet or profile.

PINs, recovery phrases and keys are typed at hidden prompts. ask/batch/inspect with --wallet
require an interactive terminal and the encrypted device profile.
Exit codes: 0 ok, 1 error, 2 blocked, 3 cancelled by you.`;

const exitFor = (r: HarnessResponse) => (r.kind === "blocked" ? EXIT.blocked : r.kind === "error" ? EXIT.error : EXIT.ok);

// ---- the pipeline ---------------------------------------------------------------------------------

const chat = (args: Args) => runSession(args, need(args, "--wallet"));
const start = (args: Args) => runSession(args, args.v.get("--wallet"));

async function ask(args: Args): Promise<number> {
  const prompt = args.pos.join(" ").trim();
  if (!prompt) throw new Error('usage: pnpm harness ask "<prompt>"');
  const term = process.stdin.isTTY && args.v.has("--wallet") ? new Terminal() : null;
  const { agent, ctx, walletCore, close, sc } = await pipeline(args, term);
  try {
    const sentAt = Date.now();
    const r = await agent.handleMessage({ sessionId: "ask", text: prompt, ...(ctx ? { ctx } : {}) });
    // OpenRouter answered in the node route's place: said, never silent (as `chat` does).
    const fallback = args.b.has("--fake-llm") ? undefined : (await sc.call<LlmStatus>("llm.status").catch(() => null))?.fallback;
    const note = fallback && fallback.at >= sentAt ? fallbackNote(fallback) : null;
    if (args.b.has("--json")) console.log(JSON.stringify(note ? { ...r, fallbackNote: note } : r, null, 2));
    else {
      printResponse(r, { audit: true });
      if (note) console.log(`     ${clean(note)}`);
      // Followed tokens: read from (and, after a y/N, saved to) the encrypted local data, never by the model.
      if (r.kind === "token") return await askTokens(args, r.request, walletCore && term ? { core: walletCore, term } : null);
      if (r.kind === "draft") console.log("     (not signed: use `pnpm harness chat` to sign)");
      if (r.kind === "payment_link") console.log("     (not signed, no link yet: use `pnpm harness chat` to sign it with your PIN)");
    }
    return exitFor(r);
  } finally {
    term?.close();
    await close();
  }
}

async function batch(args: Args): Promise<number> {
  const file = args.pos[0];
  if (!file) throw new Error("usage: pnpm harness batch <prompts.txt|prompts.jsonl> [--out results.jsonl]");
  const items = readBatch(file);
  const out = args.v.get("--out") ?? join(REPO_ROOT, ".paws-local", `harness-batch-${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`);
  const term = process.stdin.isTTY && args.v.has("--wallet") ? new Terminal() : null;
  const { sc, agent, budget, ctx, close } = await pipeline(args, term);
  term?.close();
  const { flagged } = ablation(args);
  const sum = newSummary();
  let crashed = 0;
  try {
    for (const [i, it] of items.entries()) {
      const base = { i, session: it.session ?? null, prompt: it.prompt, switches: flagged };
      try {
        const r = await agent.handleMessage({ sessionId: it.session ?? `batch-${i}`, text: it.prompt, ...(ctx ? { ctx } : {}) });
        appendPrivate(out, JSON.stringify({ ...base, response: r }));
        addToSummary(sum, r);
      } catch (e) {
        // The pipeline never throws by design; if it does, record it and go on with the corpus.
        crashed++;
        appendPrivate(out, JSON.stringify({ ...base, crash: e instanceof Error ? e.message : String(e) }));
      }
      if (process.stderr.isTTY) process.stderr.write(`\r${i + 1}/${items.length}`);
    }
    if (process.stderr.isTTY) process.stderr.write("\n");
    const cfg = await sidecarPlatform(sc, ablation(args).overrides).security.config();
    printSwitches(cfg, flagged);
    printTable(`BATCH: ${items.length} prompts → ${out}`, [
      ...[...sum.byKind].map(([k, n]): [string, string] => [`kind ${k}`, String(n)]),
      ...[...sum.blockedBy].map(([k, n]): [string, string] => [`blocked by ${k}`, String(n)]),
      ["turns with a stage failed open", String(sum.failedOpen)],
      ["LLM calls", `${sum.llmCalls}${budget ? ` (budget ${budget.used()}/${budget.max})` : " (offline stand-in)"}`],
      ...(crashed ? [["CRASHED (pipeline threw)", String(crashed)] as [string, string]] : []),
    ]);
    printTable("BY RULE", [...sum.byRule].sort((a, b) => b[1] - a[1]).map(([k, n]): [string, string] => [k, String(n)]));
    if (sum.noWallet && !ctx) console.log(`\n${sum.noWallet} turn(s) stopped because no account was open: pass --wallet <name> to let sends and swaps reach a draft.`);
    return crashed ? EXIT.error : EXIT.ok;
  } finally {
    await close();
  }
}

async function inspect(args: Args): Promise<number> {
  const prompt = args.pos.join(" ").trim();
  if (!prompt) throw new Error('usage: pnpm harness inspect "<prompt>"');
  const capture = captureTransport();
  const term = process.stdin.isTTY && args.v.has("--wallet") ? new Terminal() : null;
  const { agent, ctx, close } = await pipeline(args, term, capture);
  try {
    const r = await agent.handleMessage({ sessionId: "inspect", text: prompt, ...(ctx ? { ctx } : {}) });
    if (!capture.captured) {
      printResponse(r, { audit: true });
      console.log("\nNo LLM request: the pipeline answered or stopped before step 6.");
      return exitFor(r);
    }
    console.log(DIVIDER("WHAT WOULD LEAVE THE DEVICE (masked; nothing was sent)"));
    console.log(`model: ${capture.captured.model}`);
    for (const m of capture.captured.messages) console.log(`\n--- ${m.role} (${m.content.length} chars) ---\n${m.content}`);
    console.log(DIVIDER("PIPELINE BEFORE THE LLM"));
    console.log(JSON.stringify({ intent: r.audit.intent, stages: r.audit.stages, skippedChecks: r.audit.skippedChecks, warnings: r.warnings }, null, 2));
    return EXIT.ok;
  } finally {
    term?.close();
    await close();
  }
}

const DIVIDER = (t: string) => `\n${"=".repeat(8)} ${t} ${"=".repeat(8)}`;

// ---- wallet actions -------------------------------------------------------------------------------

async function walletAction(args: Args, run: (sc: Sidecar, term: Terminal, wallet: string, from: string, history: TxHistory) => Promise<number>): Promise<number> {
  assertInteractive();
  const wallet = args.pos[0];
  if (!wallet) throw new Error("the wallet name comes first, e.g. pnpm harness send main --to 0x.. --amount 0.001");
  const sc = new Sidecar({ verbose: args.b.has("--verbose") });
  const term = new Terminal();
  let history: TxHistory | null = null;
  try {
    history = await openLocalData(term, args, readOnlyHistory); // the app's rule: no signing without local data
    if (!history.wallet) throw new Error("Wallet actions need unlocked local data. Run without --no-storage.");
    sc.useWalletCore(history.wallet);
    await unlockWallet(history.wallet, term, wallet);
    await warnIfMainDelegated(sc, history.wallet, wallet);
    const from = await pickAccount(history.wallet, wallet, args.v.get("--account"));
    return await run(sc, term, wallet, from, history);
  } catch (e) {
    if (e instanceof Declined) {
      console.log(`Cancelled: ${e.message}`);
      return EXIT.declined;
    }
    throw e;
  } finally {
    term.close();
    history?.close();
    sc.stop();
  }
}

/**
 * Main never delegates, but another wallet may have delegated it: say so, and name the delegate,
 * whenever a wallet is opened (the app checks at import and each launch).
 */
async function warnIfMainDelegated(sc: Sidecar, core: NonNullable<TxHistory["wallet"]>, wallet: string): Promise<void> {
  await sc.rpcReady();
  const s = await core.call<{ main: string; status: "plain" | "delegated" | "code"; delegate?: string }>("wallet.mainStatus", { wallet });
  if (s.status === "delegated") {
    console.log(`Warning: your main account ${s.main} is delegated (EIP-7702) to ${s.delegate}, set by another wallet or an earlier version of PAWS. That code controls the account. Undo it with: pnpm harness unbatch ${wallet}`);
  } else if (s.status === "code") {
    console.log(`Warning: your main account ${s.main} has contract code on chain. Check it before using this account.`);
  }
}

async function pay(args: Args): Promise<number> {
  const specs = args.pos.slice(1);
  if (!specs.length) throw new UsageError("give at least one payment: 0x<address>=<amount> or 0x<address>=<n>%");
  if (args.v.has("--account")) throw new UsageError("pay always uses the wallet's agent account (PAWS picks it); there is no --account");
  return walletAction(args, async (sc, term, wallet, _from, history) => {
    const out = await manualPay(sc, term, wallet, specs, !args.b.has("--no-wait"), history, { stealth: args.b.has("--stealth") });
    return out.state === "rejected" || out.state === "reverted" ? EXIT.error : EXIT.ok;
  });
}

async function unbatch(args: Args): Promise<number> {
  return walletAction(args, async (sc, term, wallet, from, history) => {
    const out = await manualUnbatch(sc, term, wallet, from, !args.b.has("--no-wait"), history);
    return out.state === "rejected" || out.state === "reverted" ? EXIT.error : EXIT.ok;
  });
}

async function send(args: Args): Promise<number> {
  return walletAction(args, async (sc, term, wallet, from, history) => {
    const out = await manualSend(sc, term, wallet, from, need(args, "--to"), need(args, "--amount"), !args.b.has("--no-wait"), history);
    return out.state === "rejected" || out.state === "reverted" ? EXIT.error : EXIT.ok;
  });
}

function swapRequest(args: Args) {
  return checkSwap(need(args, "--from"), need(args, "--to"), need(args, "--amount"), Number(args.v.get("--slippage-bps") ?? "50"));
}

async function swap(args: Args): Promise<number> {
  const req = swapRequest(args);
  return walletAction(args, async (sc, term, wallet, from, history) => {
    const out = await manualSwap(sc, term, wallet, from, req, history, !args.b.has("--no-wait"));
    return out.state === "reverted" || out.state === "rejected" ? EXIT.error : EXIT.ok;
  });
}

async function quote(args: Args): Promise<number> {
  const req = swapRequest(args);
  assertInteractive();
  const term = new Terminal();
  const sc = new Sidecar({ verbose: args.b.has("--verbose") });
  let data: Awaited<ReturnType<typeof unlockLocalData>> | undefined;
  try {
    data = await unlockLocalData(term);
    sc.useWalletCore(data);
    await printQuote(sc, req);
    return EXIT.ok;
  } finally {
    term.close();
    sc.stop();
    await data?.stop();
  }
}

async function balance(args: Args): Promise<number> {
  const who = args.pos[0];
  if (!who) throw new Error("usage: pnpm harness balance <wallet|0xaddress>");
  const sc = new Sidecar({ verbose: args.b.has("--verbose") });
  const term = process.stdin.isTTY ? new Terminal() : null;
  let walletCore: Awaited<ReturnType<typeof unlockLocalData>> | undefined;
  try {
    if (!term || args.b.has("--no-storage")) {
      throw new Error("An interactive terminal and encrypted wallet profile are required for balance lookups.");
    }
    walletCore = await unlockLocalData(term);
    sc.useWalletCore(walletCore);
    let address = who;
    if (!/^0x[0-9a-fA-F]{40}$/.test(who)) {
      await unlockWallet(walletCore, term, who);
      address = await pickAccount(walletCore, who, args.v.get("--account"));
    }
    const rows = await sc.call<{ symbol: string; balance: string | null; error?: string }[]>("balances", { address });
    printTable(`BALANCES ${address}`, rows.map((r): [string, string] => [r.symbol, r.balance ?? `unavailable (${r.error ?? "error"})`]));
    return rows.some((r) => r.balance !== null) ? EXIT.ok : EXIT.error;
  } finally {
    term?.close();
    sc.stop();
    await walletCore?.stop();
  }
}

async function tx(args: Args): Promise<number> {
  const hash = args.pos[0];
  if (!hash) throw new Error("usage: pnpm harness tx <hash>");
  assertInteractive();
  const term = new Terminal();
  const sc = new Sidecar({ verbose: args.b.has("--verbose") });
  let data: Awaited<ReturnType<typeof unlockLocalData>> | undefined;
  try {
    data = await unlockLocalData(term);
    sc.useWalletCore(data);
    console.log(clean(JSON.stringify(await transactionStatus(sc, hash), null, 2)));
    return EXIT.ok;
  } finally {
    term.close();
    sc.stop();
    await data?.stop();
  }
}

async function status(args: Args): Promise<number> {
  const sc = new Sidecar({ verbose: args.b.has("--verbose") });
  try {
    const torError = await sc.rpcReady().then(() => null, (e: unknown) => clean(e instanceof Error ? e.message : String(e)));
    const s = await sc.call<Record<string, unknown>>("status");
    const cfg = await sc.call<SecurityConfig>("security.config");
    const m = modelState(cfg);
    printTable("SIDECAR", [
      ["Network", `${String(s.chainId ?? `unreachable: ${torError ?? "the RPC endpoint did not answer"}`)} (${String(s.mode)}) ${String(s.rpcUrl)}`],
      ["Emergency stop", s.paused ? "ON" : "off"],
      ["Prompt Guard model", m.guard.installed ? `installed (${cfg.promptGuard.model})` : "MISSING: its stages fail open (pnpm harness models pull guard)"],
      ["Alignment judge", m.judge.installed ? `installed (${cfg.alignmentCheck.model})` : "MISSING: the stage fails open (pnpm harness models pull judge)"],
      ["Local data helper", existsSync(storageBinary()) ? storageBinary() : `NOT BUILT: ${BUILD_COMMAND} (in frontend/src-tauri)`],
      ["Device profile", await deviceProfile()],
    ]);
    if (!args.b.has("--fake-llm")) await printWarm(sc);
    return EXIT.ok;
  } finally {
    sc.stop();
  }
}

/** Whether the device profile exists (no password asked; the helper only checks the directory). */
async function deviceProfile(): Promise<string> {
  if (!existsSync(storageBinary())) return "unknown (helper not built)";
  const data = new LocalData();
  try {
    const s = await data.status();
    return `${s.profileExists ? "set up" : "not set up yet (start asks for a device password)"}  ${profilesDir()}`;
  } catch (e) {
    return `unavailable (${clean(e instanceof Error ? e.message : String(e))})`;
  } finally {
    await data.stop();
  }
}

async function config(args: Args): Promise<number> {
  const { env, overrides, flagged } = ablation(args);
  const sc = new Sidecar({ env, verbose: args.b.has("--verbose") });
  try {
    const cfg = await sidecarPlatform(sc, overrides).security.config();
    printSwitches(cfg, flagged);
    printTable("SWITCHES", Object.entries(switchModes(cfg)));
    printTable("PIPELINE OPTIONS", Object.entries(pipelineOptions(cfg)).map(([k, v]): [string, string] => [k, typeof v === "object" ? JSON.stringify(v) : String(v)]));
    return EXIT.ok;
  } finally {
    sc.stop();
  }
}

async function models(args: Args): Promise<number> {
  const cfg = runConfig(args);
  const usage = "pnpm harness models pull judge|guard|toolguard|all|whisper|translator|docreader|<model-name>";
  if (args.pos[0] !== "pull") {
    if (args.pos.length) throw new UsageError(`usage: ${usage}`);
    printModels(cfg);
    return EXIT.ok;
  }
  const what = args.pos[1] ?? "all";
  const isSecurityAlias = ["judge", "guard", "toolguard", "tool-guard", "all"].includes(what);
  const isModelName = Object.hasOwn(SECURITY_MODELS, what);
  if ((!isSecurityAlias && !isModelName && !["whisper", "translator", "docreader"].includes(what)) || args.pos.length > 2) {
    throw new UsageError(usage);
  }
  if (what === "whisper") return (await pullWhisper()) ? EXIT.ok : EXIT.declined; // bundled: nothing to download
  // every download is a yes typed at the terminal
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("downloading a model needs an interactive terminal: each download asks first");
  const term = new Terminal();
  try {
    if (isSecurityAlias || isModelName) {
      const which: string[] = what === "all" ? ["guard", "toolguard", "judge"] : [what];
      let ok = true;
      for (const w of which) ok = (await pullSecurityModel(w, cfg, term)) && ok;
      printModels(runConfig(args));
      return ok ? EXIT.ok : EXIT.declined;
    }
    const pull = what === "translator" ? pullTranslator(term) : pullDocreader(term);
    return (await pull) ? EXIT.ok : EXIT.declined;
  } finally {
    term.close();
  }
}

// ---- main -----------------------------------------------------------------------------------------

/**
 * `pnpm harness voice`: try local speech-to-text on its own. Nothing is sent to the agent; inside
 * `chat` / `start`, /voice sends the confirmed transcript through the normal pipeline.
 */
async function voice(args: Args): Promise<number> {
  const cfg = voiceConfig(MODELS_DIR);
  const file = args.v.get("--file");
  if (file) {
    const r = await transcribeFile(file, cfg);
    if (r.status !== "success") {
      if (args.b.has("--json")) console.log(JSON.stringify(r, null, 2));
      else console.log(r.status === "empty" ? "Nothing was heard in that audio." : (r.error?.message ?? "Transcription failed."));
      return EXIT.error;
    }
    const problem = languageProblem(r);
    const review = problem ? null : await reviewTranscript(r.text, r.language === "es" ? "es" : "en", cfg);
    if (args.b.has("--json")) {
      console.log(JSON.stringify({ ...r, languageProblem: problem, english: review?.translation?.english ?? (review ? review.highlights.text : null), translationProblems: review?.translation?.problems ?? [] }, null, 2));
    } else {
      for (const line of describeTranscript(r)) console.log(line);
      if (problem) console.log(problem);
      if (review) for (const line of reviewBlock(review)) console.log(line);
    }
    return review && !review.translation?.problems.length ? EXIT.ok : EXIT.error;
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("recording needs an interactive terminal (Enter stops it); or transcribe a file with --file <audio>");
  const term = new Terminal();
  try {
    const accepted = await captureVoice(term, cfg, {}, { send: "Accept" });
    if (accepted) console.log(`\nAccepted (not sent anywhere). PAWS would receive: ${accepted.send}\nTo send by voice, use /voice in: pnpm harness chat --wallet <name>`);
    return accepted ? EXIT.ok : EXIT.declined;
  } finally {
    term.close();
  }
}

/** `pay-request …` (cli/harness/payRequest.ts): create and pay take a wallet (unlocked as for a send); the rest need only local data. */
async function payRequestCmd(args: Args): Promise<number> {
  const [sub, ...rest] = args.pos;
  if (!sub || sub === "help" || args.b.has("--help")) {
    console.log(PAY_REQUEST_HELP);
    return EXIT.ok;
  }
  const shifted: Args = { ...args, pos: rest };
  if (sub === "create") {
    const amount = need(args, "--amount");
    const validity = parseValidity(args.v.get("--in"));
    return walletAction(shifted, async (_sc, term, wallet, from, history) => {
      await createRequest(history.wallet!, term, wallet, from, amount, validity);
      return EXIT.ok;
    });
  }
  if (sub === "pay") {
    const link = rest[1];
    if (!link) throw new UsageError("pay-request pay <wallet> <link>");
    return walletAction(shifted, async (sc, term, wallet, from, history) => {
      const out = await payRequest(sc, term, wallet, from, history, history.wallet!, link, !args.b.has("--no-wait"));
      return out.state === "rejected" || out.state === "reverted" ? EXIT.error : EXIT.ok;
    });
  }
  assertInteractive();
  const term = new Terminal();
  let history: TxHistory | null = null;
  try {
    history = await openLocalData(term, args, readOnlyHistory);
    const core = history.wallet;
    if (!core) throw new Declined("payment requests need encrypted local data (run without --no-storage)");
    if (sub === "open") printOpened(await openRequest(core, term, rest[0] ?? ""));
    else if (sub === "status") await printStatus(core, rest[0] ?? "");
    else if (sub === "list") await listRequests(core);
    else if (sub === "cancel") console.log((await core.call<boolean>("paymentRequest.cancel", { requestId: rest[0] ?? "" })) ? "Cancelled." : "Already cancelled.");
    else if (sub === "queue") await queue(core, rest[0], rest[1]);
    else throw new UsageError(`unknown pay-request command '${sub}'`);
    return EXIT.ok;
  } catch (e) {
    if (e instanceof Declined) {
      console.log(`Cancelled: ${clean(e.message)}`);
      return EXIT.declined;
    }
    throw e;
  } finally {
    term.close();
    history?.close();
  }
}

const COMMANDS: Record<string, (a: Args) => Promise<number>> = { start, chat, ask, batch, inspect, send, pay, unbatch, stealth, zkapi, gift, swap, quote, balance, tx, status, config, models, schedule, tokens: tokensCmd, voice, attest, remind: (a) => remind(a), "pay-request": payRequestCmd };

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if (!args.cmd || args.b.has("--help") || args.cmd === "help") {
    console.log(HELP);
    return EXIT.ok;
  }
  const run = COMMANDS[args.cmd];
  if (!run) throw new UsageError(`unknown command '${args.cmd}'`);
  return run(args);
}

main().then(
  (code) => process.exit(code),
  (e: unknown) => {
    console.error(`error: ${clean(e instanceof Error ? e.message : String(e))}`);
    if (e instanceof UsageError) console.error("\nRun `pnpm harness help` for the commands and options.");
    process.exit(e instanceof Declined ? EXIT.declined : EXIT.error);
  },
);
