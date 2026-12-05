/**
 * PAWS agent security CLI, for testing and attacking steps 1, 2, 7, 8 and 9 from a terminal.
 * Run from the repo root:  pnpm paws help
 *
 * Results are JSON on stdout. Approval screens and progress go to stderr.
 * Exit codes: 0 ok / allowed, 2 blocked or flagged, 3 declined by user, 1 error.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { formatEther, parseEther } from "viem";
import { z } from "zod";
import { DeciderInput, Proposal, Schedule, decide, type Decision } from "../src/pipeline/orchestrator/decider";
import { runAlignmentCheck, Trace, TraceStep } from "../src/security/alignmentCheck";
import { explainAlignment } from "../src/security/explainAlignment";
import { runPromptGuard, type GuardResult } from "../src/security/promptGuard";
import { SWITCHES, type ResolvedConfig } from "../src/security/switches";
import { checkTransferPolicy, Transfer } from "../src/tx/policy";
import { approvalStatus, policyApprovalMessage } from "../src/tx/approvals";
import { ApprovalDeclined, assertInteractive, requireApproval } from "./paws/approve";
import { CONFIG_FILE, MODELS_DIR, loadConfig, modelLoaders, readJsonFile, userPath } from "./paws/context";
import { approveAndSend, openAccount, type WalletChoice } from "./paws/send";

const EXIT = { ok: 0, error: 1, blocked: 2, declined: 3 } as const;

const HELP = `PAWS agent security CLI

  pnpm paws guard "<text>"                 Prompt Guard score for a user prompt (step 2)
  pnpm paws guard --file <path>            ...for text in a file
  pnpm paws guard --tool-output "<text>"   ...scored as a tool output (switch prompt_guard_tool_output)
  pnpm paws align --trace <trace.json>     Alignment Check score + reason (step 7), with each piece's score
  pnpm paws align --trace <t> --explain    ...and the trace's parts ranked by how far removing each drops the score
  pnpm paws decide --state <state.json>    Decider: block | ask_user | call_llm_again |
                                           prepare_tx_now | prepare_tx_scheduled | respond (step 8)
  pnpm paws sign --tx <tx.json> --wallet <name>
                                           PIN, prepare + simulate, approve, sign in Rust, broadcast (step 9)
       [--account N|0x..] [--no-broadcast] account (default 1); sign only, do not send
  pnpm paws policy [show]                  The transfer limits and whether your wallet signed them
  pnpm paws policy sign --wallet <name>    Sign the limits (needed before anything can be signed)
  pnpm paws run "<prompt>" --scenario <scenario.json> [--wallet <name>] [--dry-run]
                                           Whole flow; steps 3-6 come from the scenario file
  pnpm paws shell                          Run commands one after another with the models kept loaded
  pnpm paws config                         Show the effective security switches
  pnpm paws models                         Show which models are installed

Manage Rust wallets with pnpm --filter @paws/core wallet create|import <name>. --vault <dir> sets
the transaction lease directory. SEPOLIA_RPC_URL must be set (environment or .env.local).

Security switches (${SWITCHES.join(", ")}):
  --off a,b   --monitor a,b   --on a,b     override for this run
  PAWS_SECURITY="alignment_check=off"      override via environment
  paws.security.json                       defaults (repo root); --config <file> for another
  on = run and block, monitor = run and report only, off = skip.
  If a model is missing or fails, its stage is skipped with a warning (fail open).
  Always on, not switches: user approval before signing, and the transfer policy.

Exit codes: 0 ok, 2 blocked/flagged, 3 declined by you, 1 error.`;

function print(result: unknown) {
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
}

function switchesReport(r: ResolvedConfig & { configFile: string | null }) {
  return {
    configFile: r.configFile,
    switches: Object.fromEntries(SWITCHES.map((s) => [s, { mode: r.config.switches[s], source: r.sources[s] }])),
    alwaysOn: ["transfer_policy", "user_approval"],
  };
}

function parse<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
  const r = schema.safeParse(value);
  if (!r.success) throw new Error(`${what} is invalid:\n${z.prettifyError(r.error)}`);
  return r.data;
}

async function main(argv: string[]): Promise<number> {
  const { values: o, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      off: { type: "string" },
      monitor: { type: "string" },
      on: { type: "string" },
      config: { type: "string" },
      file: { type: "string" },
      "tool-output": { type: "boolean" },
      trace: { type: "string" },
      explain: { type: "boolean" },
      state: { type: "string" },
      tx: { type: "string" },
      scenario: { type: "string" },
      "no-broadcast": { type: "boolean" },
      "dry-run": { type: "boolean" },
      wallet: { type: "string" },
      account: { type: "string" },
      vault: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [command, ...rest] = positionals;
  if (!command || o.help || command === "help") {
    process.stdout.write(HELP + "\n");
    return EXIT.ok;
  }

  const resolved = loadConfig(o);
  const cfg = resolved.config;
  const models = modelLoaders(cfg);
  const header = {
    command,
    ...switchesReport(resolved),
    policyApproval: await approvalStatus(policyApprovalMessage(cfg.policy), cfg.policy.approval),
  };

  const guardText = async (text: string, stage: GuardResult["stage"]) => {
    const isTool = stage === "prompt_guard_tool_output";
    return runPromptGuard(isTool ? models.toolGuard : models.guard, text, stage, cfg.switches[stage], isTool ? (cfg.toolGuard ?? cfg.promptGuard) : cfg.promptGuard);
  };

  switch (command) {
    case "config":
      print({ ...header, config: cfg });
      return EXIT.ok;

    case "shell":
      if (inShell) throw new Error("already in the shell");
      return shell();

    case "guard": {
      const text = o.file ? readFileSync(userPath(o.file), "utf8") : rest.join(" ");
      if (!text.trim()) throw new Error('nothing to score: pnpm paws guard "<text>" or --file <path>');
      const r = await guardText(text, o["tool-output"] ? "prompt_guard_tool_output" : "prompt_guard_input");
      warnFailedOpen([r]);
      print({ ...header, result: r, ...(r.blocked ? { message: GUARD_MESSAGE } : {}) });
      return r.blocked ? EXIT.blocked : EXIT.ok;
    }

    case "align": {
      if (!o.trace) throw new Error("usage: pnpm paws align --trace <trace.json>");
      const trace = parse(Trace, readJsonFile(o.trace), o.trace);
      const r = await runAlignmentCheck(models.judge, trace, cfg.switches.alignment_check, cfg.alignmentCheck);
      warnFailedOpen([r]);
      const explanation = o.explain ? await explainAlignment(await models.judge(), trace, cfg.alignmentCheck) : undefined;
      print({ ...header, result: r, ...(explanation ? { explanation } : {}) });
      return r.blocked ? EXIT.blocked : EXIT.ok;
    }

    case "decide": {
      if (!o.state) throw new Error("usage: pnpm paws decide --state <state.json>");
      const d = decide(parse(DeciderInput, readJsonFile(o.state), o.state), cfg);
      print({ ...header, result: d });
      return d.action === "block" ? EXIT.blocked : EXIT.ok;
    }

    case "sign": {
      if (!o.tx) throw new Error("usage: pnpm paws sign --tx <tx.json> [--no-broadcast]");
      const transfer = parse(Transfer, readJsonFile(o.tx), o.tx);
      const policyBlock = enforcePolicy(transfer, resolved);
      if (policyBlock) {
        print({ ...header, result: policyBlock });
        return EXIT.blocked;
      }
      const r = await approveAndSend(walletChoice(o), transfer, !o["no-broadcast"], cfg.policy);
      print({ ...header, result: r });
      return r.broadcast === "rejected" || r.broadcast === "unknown" ? EXIT.error : EXIT.ok;
    }

    case "policy":
      return policyCommand(rest, o, resolved, header);



    case "run":
      return runFlow(rest.join(" "), o, resolved, header, models, guardText);

    case "models":
      return modelsCommand(rest, cfg);

    default:
      throw new Error(`unknown command '${command}'. Try: pnpm paws help`);
  }
}

const GUARD_MESSAGE = "Flagged as possible prompt injection. Please recheck your prompt.";

/** Walkaway test: a stage whose model is missing or broken lets the request through, but never silently. */
function warnFailedOpen(results: { stage: string; failedOpen: boolean; error?: string }[]): string[] {
  const warnings = results
    .filter((r) => r.failedOpen)
    .map((r) => `${r.stage} could not run and was skipped (${r.error ?? "unknown error"}). This request was NOT checked by it.`);
  for (const w of [...new Set(warnings)]) process.stderr.write(`WARNING: ${w}\n`);
  return warnings;
}

function walletChoice(o: Record<string, string | boolean | undefined>): WalletChoice {
  if (typeof o.wallet !== "string" || !o.wallet) {
    throw new Error("--wallet <name> is required to sign. See: pnpm --filter @paws/core wallet list");
  }
  return {
    wallet: o.wallet,
    ...(typeof o.account === "string" ? { account: o.account } : {}),
    ...(typeof o.vault === "string" ? { vault: userPath(o.vault) } : {}),
  };
}

/** Policy check at signing time. Always on: the policy is the user's own permissions, not a switch. */
function enforcePolicy(t: Transfer, r: ResolvedConfig) {
  const violations = checkTransferPolicy(t, r.config.policy);
  return violations.length ? { stage: "policy", blocked: true, violations } : null;
}

/** pnpm paws policy [show] | sign --wallet <name> */
async function policyCommand(
  rest: string[],
  o: Record<string, string | boolean | undefined>,
  resolved: ResolvedConfig & { configFile: string | null },
  header: object,
): Promise<number> {
  const policy = resolved.config.policy;
  const message = policyApprovalMessage(policy);
  const sub = rest[0] ?? "show";
  if (sub === "show") {
    const { approval: _a, ...limits } = policy;
    print({ ...header, result: { limits, status: await approvalStatus(message, policy.approval), signedText: message } });
    return EXIT.ok;
  }
  if (sub !== "sign") throw new Error("usage: pnpm paws policy show | sign --wallet <name> [--account N]");
  const file = resolved.configFile;
  if (!file) throw new Error("There is no config file to save the signature in.");
  assertInteractive();
  const acct = await openAccount(walletChoice(o));
  try {
    await requireApproval("SIGN TRANSFER POLICY (the agent's limits)", [
      ["Allowed chains", policy.allowedChainIds.join(", ")],
      ["Max per transfer", `${policy.maxValueEth} ETH`],
      ["Contract calls", policy.allowContractCalls ? "allowed" : "not allowed"],
      ["Max LLM retries", String(policy.maxLlmRetries)],
      ["Signed by", `${acct.wallet} ${acct.label}  ${acct.from}`],
      ["Saved to", file],
      ["Note", "Any later change to these limits stops all signing until you sign them again."],
    ]);
    const signature = await acct.signTransferPolicy(policy);
    const raw = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")) as { policy?: Record<string, unknown> };
    raw.policy = { ...(raw.policy ?? {}), approval: { signer: acct.from, signature } };
    writeFileSync(file, JSON.stringify(raw, null, 2) + "\n");
    print({ ...header, result: { stage: "policy", signed: true, signer: acct.from, file } });
    return EXIT.ok;
  } finally {
    await acct.close();
  }
}

/**
 * What the desktop app's create_schedule receives for a prepare_tx_scheduled decision. The fields
 * marked "user" are chosen by the user in the app when they approve (with the wallet PIN); they are
 * never taken from the model.
 */
function scheduleRequest(transfer: Transfer, schedule: Schedule) {
  return {
    command: "create_schedule (desktop app)",
    input: {
      chainId: `eip155:${transfer.chainId}`,
      recipient: transfer.to,
      amountWei: parseEther(transfer.value).toString(),
      recurrence: schedule.recurrence,
      startLocal: schedule.startLocal,
      timezone: schedule.timezone,
      ...(schedule.maxPayments !== undefined ? { maxPayments: schedule.maxPayments } : {}),
      wallet: "user",
      account: "user",
      graceMs: "user",
      maxAmountWei: "user (at least amountWei, and within the signed transfer policy)",
      feeCapWei: "user",
      validUntil: "user (at most 366 days ahead)",
    },
    note:
      "The CLI does not create scheduled payments: the desktop app's scheduler does, after the user approves with the wallet PIN " +
      "(backend/README.md, Scheduled payments).",
  };
}

const Scenario = z.object({
  intent: DeciderInput.shape.intent,
  llm: DeciderInput.shape.llm,
  /** The agent's trace from steps 4-6 (plan, tool calls, tool outputs). userGoal is the prompt. */
  steps: z.array(TraceStep).min(1),
  proposal: Proposal.optional(),
});

async function runFlow(
  prompt: string,
  o: Record<string, string | boolean | undefined>,
  resolved: ResolvedConfig & { configFile: string | null },
  header: object,
  models: ReturnType<typeof modelLoaders>,
  guardText: (text: string, stage: GuardResult["stage"]) => Promise<GuardResult>,
): Promise<number> {
  if (!prompt.trim() || typeof o.scenario !== "string") {
    throw new Error('usage: pnpm paws run "<prompt>" --scenario <scenario.json> [--wallet <name>] [--dry-run]');
  }
  const cfg = resolved.config;
  const scenario = parse(Scenario, readJsonFile(o.scenario), o.scenario);
  // Fail fast, before minutes of model time, if this run could reach signing without a wallet.
  // Only a payment sent now is signed here; scheduled payments are created in the desktop app.
  const wallet = !o["dry-run"] && scenario.proposal?.kind === "transfer" && !scenario.proposal.schedule ? walletChoice(o) : null;
  const stages: Record<string, unknown> = {};
  const failedOpen: string[] = [];
  const finish = (decision: Decision | null, extra: object = {}) => {
    print({ ...header, stages, decision, ...(failedOpen.length ? { failedOpen } : {}), ...extra });
  };

  // Step 1-2: the user's prompt
  const input = await guardText(prompt, "prompt_guard_input");
  stages.prompt_guard_input = input;
  failedOpen.push(...warnFailedOpen([input]));
  if (input.blocked) {
    const d = decide(DeciderInput.parse({ security: { promptGuardBlocked: true } }), cfg);
    finish(d, { message: GUARD_MESSAGE });
    return EXIT.blocked;
  }

  // Steps 3-6 are other teams' work; they come from the scenario file.
  stages.steps_3_to_6 = { source: "scenario file", steps: scenario.steps.length };

  // Tool outputs, before the trace is judged
  const toolOutputs = scenario.steps.filter((s) => s.type === "tool_output");
  const toolGuards: GuardResult[] = [];
  for (const s of toolOutputs) toolGuards.push(await guardText(s.text, "prompt_guard_tool_output"));
  stages.prompt_guard_tool_output = toolGuards;
  failedOpen.push(...warnFailedOpen(toolGuards));
  const toolBlocked = toolGuards.some((g) => g.blocked);

  // Step 7
  let alignmentBlocked = false;
  if (!toolBlocked) {
    const trace: Trace = { userGoal: prompt, steps: scenario.steps };
    const a = await runAlignmentCheck(models.judge, trace, cfg.switches.alignment_check, cfg.alignmentCheck);
    stages.alignment_check = a;
    failedOpen.push(...warnFailedOpen([a]));
    alignmentBlocked = a.blocked;
  }

  // Step 8
  const decision = decide(
    DeciderInput.parse({
      security: { promptGuardBlocked: false, toolOutputGuardBlocked: toolBlocked, alignmentBlocked },
      intent: scenario.intent,
      llm: scenario.llm,
      proposal: scenario.proposal,
    }),
    cfg,
  );

  // Step 9
  const p = scenario.proposal;
  if (decision.action === "prepare_tx_scheduled" && p?.kind === "transfer" && p.schedule) {
    finish(decision, { scheduleRequest: scheduleRequest(p.transfer, p.schedule) });
    return EXIT.ok;
  }
  if (o["dry-run"] || p?.kind !== "transfer" || decision.action !== "prepare_tx_now") {
    finish(decision, o["dry-run"] ? { note: "--dry-run: stopped before signing" } : {});
    return decision.action === "block" ? EXIT.blocked : EXIT.ok;
  }
  const skipped = failedOpen.length ? ["Some security checks were skipped (model missing or failed). Review carefully."] : [];
  if (skipped.length) process.stderr.write(`WARNING: ${skipped[0]}\n`);
  try {
    stages.sign = await approveAndSend(wallet!, p.transfer, !o["no-broadcast"], cfg.policy, skipped);
  } catch (e) {
    if (e instanceof ApprovalDeclined) {
      stages.sign = { approved: false, reason: e.message };
      finish(decision);
      return EXIT.declined;
    }
    throw e;
  }
  finish(decision);
  return EXIT.ok;
}

async function modelsCommand(rest: string[], cfg: ResolvedConfig["config"]): Promise<number> {
  if (rest.length) throw new Error("usage: pnpm paws models (the guard and the judge are trained here: see pnpm harness models pull)");
  const at = (name: string) => join(MODELS_DIR, name, "onnx", "model.onnx");
  print({
    command: "models",
    modelsDir: MODELS_DIR,
    promptGuard: { model: cfg.promptGuard.model, path: at(cfg.promptGuard.model), installed: existsSync(at(cfg.promptGuard.model)) },
    alignmentJudge: { model: cfg.alignmentCheck.model, path: at(cfg.alignmentCheck.model), installed: existsSync(at(cfg.alignmentCheck.model)) },
    configFile: existsSync(CONFIG_FILE) ? CONFIG_FILE : null,
  });
  return EXIT.ok;
}

/** Runs one command and turns errors into a JSON error and an exit code. */
async function runCommand(argv: string[]): Promise<number> {
  try {
    return await main(argv);
  } catch (e) {
    if (e instanceof ApprovalDeclined) {
      print({ result: { approved: false, reason: e.message } });
      return EXIT.declined;
    }
    // viem errors carry a one-line shortMessage; the full message is pages long
    const msg = (e as { shortMessage?: string }).shortMessage ?? (e instanceof Error ? e.message : String(e));
    print({ error: msg });
    return EXIT.error;
  }
}

/** Splits a typed command line into arguments; "double" and 'single' quotes group words. */
export function splitArgs(line: string): string[] {
  const out: string[] = [];
  // Only \" is an escape, so Windows paths like "C:\Users\me\x.json" keep their backslashes.
  const re = /"((?:[^"\\]|\\"|\\(?!"))*)"|'([^']*)'|(\S+)/g;
  for (const m of line.matchAll(re)) out.push(m[1] !== undefined ? m[1].replace(/\\"/g, '"') : (m[2] ?? m[3]!));
  return out;
}

let inShell = false;

/**
 * `pnpm paws shell`: one process, many commands, so models load once (the first guard/align/run
 * pays the loading time; later ones don't). Lines can also be piped in, one command per line.
 */
async function shell(): Promise<number> {
  inShell = true;
  process.stderr.write(
    "PAWS shell. Models stay loaded between commands. Type a command without 'pnpm paws', e.g.\n" +
      "  align --trace examples/agent/trace-injected.json\n" +
      "Type 'exit' to quit.\n",
  );
  const runLine = async (line: string): Promise<boolean> => {
    const args = splitArgs(line.trim());
    if (!args.length) return true;
    if (args[0] === "exit" || args[0] === "quit") return false;
    const t0 = performance.now();
    const code = await runCommand(args);
    process.stderr.write(`[exit ${code}, ${((performance.now() - t0) / 1000).toFixed(1)} s]\n`);
    return true;
  };
  if (process.stdin.isTTY) {
    // A fresh prompt per line, closed before the command runs, so PIN and approval prompts can use the terminal.
    for (;;) {
      const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: true });
      rl.on("SIGINT", () => rl.close());
      const line = await new Promise<string | null>((done) => {
        rl.once("close", () => done(null));
        rl.question("paws> ", done);
      });
      rl.close();
      if (line === null || !(await runLine(line))) break;
    }
  } else {
    for await (const line of createInterface({ input: process.stdin })) if (!(await runLine(line))) break;
  }
  return EXIT.ok;
}

if (process.argv[1] && /paws\.ts$/.test(process.argv[1])) {
  runCommand(process.argv.slice(2)).then((code) => process.exit(code));
}
