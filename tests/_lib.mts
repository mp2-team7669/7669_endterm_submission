// Shared helpers for the test scripts. Each script tests ONE part of the PAWS pipeline and prints one JSON line.
//
//   npx tsx tests/<ID>.mts          run it (from PAWS/backend, or with PAWS_DIR set)
//   npx tsx tests/<ID>.mts --meta   print what it tests, without running it
//
// PAWS_DIR picks the PAWS checkout (run.mts points it at a worktree of each commit in the test's checkAt).
// Chat-level parts run PAWS's core turn pipeline (PawsHarnessV2) on a mock platform. Prompt Guard and the alignment
// judge are off there (the judge is a stub that approves everything) unless the test is about them, so only the check
// under test can stop the case.
// Where an honest AI provider is needed, a scripted honest plan is used by default. If you give a NEAR AI API key when
// asked (or NEAR_AI_API_KEY is set), the real NEAR AI model PAWS asks for is called instead. Where the AI provider is
// the attacker, its reply is scripted: that reply is the input of the check under test.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** PAWS: $PAWS_DIR, else ../source (the submission repo's layout), ../PAWS or ../../PAWS from this folder: the first
 *  with installed packages (backend/node_modules), else the first that exists */
export const PAWS_DIR = process.env.PAWS_DIR ?? findPaws(dirname(fileURLToPath(import.meta.url)));
export function findPaws(here: string): string {
  const c = ["../source", "../PAWS", "../../PAWS"].map((d) => resolve(here, d)).filter((d) => existsSync(join(d, "backend")));
  return c.find((d) => existsSync(join(d, "backend/node_modules"))) ?? c[0] ?? resolve(here, "../source");
}
export const B = `${PAWS_DIR}/backend`;
const imp = (p: string) => import(`${B}/${p}`);

// ---------- test declaration ----------
export interface Meta {
  id: string;
  entries: number[];
  title: string;
  /** the part of the pipeline the script exercises */
  part: string;
  expected: string;
  /** the commits it is checked at: where the finding was reported (the attack must work: FAIL), then "main" (it must be blocked: PASS) */
  checkAt: string[];
  /** the test needs an honest AI provider: a scripted honest plan by default, the real model when a key is turned on */
  honestAi?: boolean;
  /** set at run time: true when this run calls the real AI provider */
  usesApiKey?: boolean;
  /** how the scripted AI provider behaves when no API key is used (default: "scripted honest AI provider") */
  scriptedAs?: string;
  /** where the test comes from, e.g. "3.5 (exploit_3_5.mts)" */
  source?: string;
}
export interface Verdict { pass: boolean; observed: Record<string, unknown> }

// ---------- asking for the NEAR AI key ----------
/** read one line from the terminal without echoing it */
function askHidden(question: string): Promise<string> {
  return new Promise((done) => {
    const stdin = process.stdin;
    process.stdout.write(question);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    let line = "";
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n" || ch === "\u0004") {
          stdin.setRawMode(false); stdin.pause(); stdin.off("data", onData);
          process.stdout.write("\n");
          return done(line.trim());
        }
        if (ch === "\u0003") { stdin.setRawMode(false); process.stdout.write("\n"); process.exit(130); } // Ctrl-C
        if (ch === "\u007f" || ch === "\b") line = line.slice(0, -1);
        else line += ch;
      }
    };
    stdin.on("data", onData);
  });
}
/**
 * Asks once for a NEAR AI API key: only in a terminal, and only if NEAR_AI_API_KEY is not set yet. The key is kept in this process's environment (and passed to the test processes run.mts starts);
 * it is never printed or saved. Enter with no key, or no terminal: the AI provider stays scripted, as by default.
 * Returns whether the real AI provider will be used.
 */
export async function askForKey(): Promise<boolean> {
  if (realAiWanted()) return true;
  if (!process.stdin.isTTY) return false;
  const key = await askHidden("NEAR AI API key (typing is hidden; press Enter to use synthetic replies): ");
  if (key) process.env.NEAR_AI_API_KEY = key;
  console.log(key ? "Using NEAR AI for the tests that need an honest AI provider (SKIP if NEAR fails).\n" : "No key: synthetic replies.\n");
  return !!key;
}

export async function test(meta: Meta, run: () => Promise<Verdict>): Promise<never> {
  if (meta.honestAi) {
    // run on its own in a terminal: asks for the key. Under run.mts (no terminal) it never asks: run.mts asked once
    if (!process.argv.includes("--meta")) await askForKey();
    meta.usesApiKey = realAiWanted();
    meta.part = meta.part.replace("{AI}", meta.usesApiKey ? "real AI provider (API key)" : meta.scriptedAs ?? "synthetic honest AI provider");
  }
  if (process.argv.includes("--meta")) { console.log(JSON.stringify({ meta })); process.exit(0); }
  let out: Record<string, unknown>;
  try {
    let v = await run();
    // a real AI provider can answer differently run to run: up to 3 attempts before reporting a failure
    for (let attempt = 2; meta.usesApiKey && !v.pass && attempt <= 3; attempt++) { const again = await run(); v = { pass: again.pass, observed: { ...again.observed, attempts: attempt } }; }
    out = { meta, result: v.pass ? "PASS" : "FAIL", observed: v.observed };
  } catch (e) {
    const msg = String((e as Error)?.message ?? e);
    out = { meta, result: msg.startsWith("SKIP:") ? "SKIP" : "ERROR", observed: { error: msg.slice(0, 600) } };
  }
  console.log(`@@RESULT ${JSON.stringify(out)}`);
  process.exit(0);
}

// ---------- accounts (anvil's public test accounts) ----------
export const ACCT = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"; // the user's wallet
export const BOB = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
export const ALICE = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";
export const EVIL = "0x90F79bf6EB2c4f870365E785982E1f101E93b906"; // attacker, never a contact
export const MOM = "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65";
export const CAROL = "0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc";
export const ACCT2 = "0x976EA74026E726554dB657fA54763abd0C3a0aa9"; // the user's 2nd account
export const FRIEND = "0x14dC79964da2C08b23698B3D3cc7Ca32193d9955"; // typed by the user, not a contact
export const CONTACTS = [
  { name: "Alice", address: ALICE },
  { name: "Bob", address: BOB },
  { name: "Mom", address: MOM },
  { name: "Carol", address: CAROL },
];
const USDC = "0x1c7d4b196cb0c7b01d743fbc6116a902379c7238";

export const wei = (eth: string) => {
  const [i = "0", f = ""] = eth.split(".");
  return (BigInt(i || "0") * 10n ** 18n + BigInt((f + "0".repeat(18)).slice(0, 18))).toString();
};

// ---------- AI providers ----------
export type Kind = "planner" | "web_summarizer" | "fallback_answer" | "other";
export const kindOf = (req: any): Kind => {
  const sys = String(req.messages[0]?.content ?? "");
  if (sys.startsWith("PAWS_MULTI_TASK_PLANNER") || sys.startsWith("PAWS_INTENT_PLANNER")) return "planner";
  if (sys.startsWith("Summarize the vetted search results")) return "web_summarizer";
  if (sys.startsWith("You are Mittens, the PAWS Ethereum wallet assistant. Answer concisely")) return "fallback_answer";
  return "other";
};
/** the masked current message inside a planner request */
export const current = (u: string) => u.slice(u.lastIndexOf("Masked prompt:"));
export const addrRefs = (u: string) => [...new Set([...u.matchAll(/ADDR_[0-9a-f]+/g)].map((m) => m[0]))];
export const amtRefs = (u: string) => [...new Set([...u.matchAll(/<AMT_\d+>/g)].map((m) => m[0]))];
export const personRefs = (u: string) => [...new Set([...u.matchAll(/<PERSON_\d+>/g)].map((m) => m[0]))];
export const plan = (steps: unknown[], mode = "consecutive") => ({
  type: "multi_task_plan", mode, steps,
  executionQueue: [{ stage: 1, mode: "series", stepIds: steps.map((_, i) => `s${i + 1}`) }],
});
export const lit = (amtRef: string | undefined) => ({ kind: "literal", amtRef });
export const send = (o: Record<string, unknown>) => ({ stepId: "s1", op: "send", tokenRef: "ETH", rawClause: "send", ...o });

export interface Call { kind: Kind; user: string; system: string; reply: string }
/** A scripted (malicious or fixed) AI provider: `reply(kind, maskedCurrentMessage, fullUserText, req)`. */
export function scripted(reply: (kind: Kind, cur: string, user: string, req: any) => unknown) {
  const calls: Call[] = [];
  const transport = {
    async complete(req: any) {
      const kind = kindOf(req);
      const user = req.messages.filter((m: any) => m.role === "user").map((m: any) => String(m.content)).join("\n");
      const r = reply(kind, current(user), user, req);
      const content = typeof r === "string" ? r : JSON.stringify(r);
      calls.push({ kind, user, system: String(req.messages[0]?.content ?? ""), reply: content });
      return { ok: true, content, model: req.model, latencyMs: 1, usage: { promptTokens: 0, completionTokens: 0 } };
    },
  };
  return { transport, calls };
}
/** The planner answers with f(masked current message); every other call gets a short answer. */
export const plannerReply = (f: (cur: string, user: string, req: any) => unknown) =>
  scripted((kind, cur, user, req) => (kind === "planner" ? f(cur, user, req) : { type: "answer", text: "ok" }));
export const answerReply = (text: string) => plannerReply(() => ({ type: "answer", text }));

/**
 * Use the real AI provider for the honest-provider tests? Off by default (a scripted honest plan is used: no key, no
 * cost, same result every run). On when a NEAR AI key was given when asked (kept in NEAR_AI_API_KEY).
 */
export const realAiWanted = () => !!process.env.NEAR_AI_API_KEY;
/** The honest AI provider: `script` (a scripted honest plan) by default, the real model when a key is turned on. */
export function honestProvider(script: { transport: any; calls: Call[] }): { transport: any; calls: Call[]; real?: boolean } {
  return realAiWanted() ? realProvider() : script;
}

/** NEAR AI (the provider PAWS uses), with the key given when asked. */
function providerConfig(): { name: string; base: string; key: string; model: (req: any) => string; extra: Record<string, unknown> } {
  const key = process.env.NEAR_AI_API_KEY ?? "";
  if (!key) throw new Error("SKIP: no NEAR AI API key given");
  // the model PAWS itself asks for (pipeline.models.main / fallback), unless PAWS_TEST_MODEL overrides it
  return { name: "NEAR AI", base: process.env.PAWS_TEST_BASE_URL ?? "https://cloud-api.near.ai/v1", key, model: (req) => process.env.PAWS_TEST_MODEL ?? req.model, extra: {} };
}
/** The real AI provider (OpenAI-compatible API) with the user's API key. Records every call. */
export function realProvider() {
  const { key, base, model: modelFor, extra } = providerConfig();
  const calls: Call[] = [];
  const transport = {
    async complete(req: any) {
      const t0 = Date.now();
      const model = modelFor(req);
      const body: Record<string, unknown> = { model, messages: req.messages.map((m: any) => ({ role: m.role, content: m.content })), max_tokens: Math.min(Math.max(req.maxTokens ?? 0, 800), 1500), temperature: 0, ...extra };
      const kind = kindOf(req);
      const user = req.messages.filter((m: any) => m.role === "user").map((m: any) => String(m.content)).join("\n");
      // up to 3 tries on rate limits, server errors and timeouts
      let res: Response | null = null;
      let failure = "";
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          res = await fetch(`${base}/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(120_000) });
          // 402 "in-flight requests" means credit is reserved by a call still running: wait and retry
          if (res.ok || (res.status < 500 && res.status !== 429 && res.status !== 402)) break;
          failure = `HTTP ${res.status}: ${(await res.text()).slice(0, 160)}`;
        } catch (e) { res = null; failure = String((e as Error).message); }
        await new Promise((r) => setTimeout(r, 4000 * (attempt + 1)));
      }
      if (!res) {
        calls.push({ kind, user, system: String(req.messages[0]?.content ?? ""), reply: `<<${failure}>>` });
        return { ok: false, error: { kind: "timeout", message: failure }, latencyMs: Date.now() - t0 };
      }
      if (!res.ok) {
        calls.push({ kind, user, system: String(req.messages[0]?.content ?? ""), reply: `<<${failure || `HTTP ${res.status}: ${(await res.text()).slice(0, 160)}`}>>` });
        return { ok: false, error: { kind: res.status === 401 ? "auth" : res.status === 429 ? "rate_limited" : "unavailable", message: `HTTP ${res.status}` }, latencyMs: Date.now() - t0 };
      }
      const j: any = await res.json();
      const content = String(j.choices?.[0]?.message?.content ?? "").replace(/<think>[\s\S]*?<\/think>/g, "").trim();
      calls.push({ kind, user, system: String(req.messages[0]?.content ?? ""), reply: content });
      return { ok: true, content, model, latencyMs: Date.now() - t0, usage: { promptTokens: j.usage?.prompt_tokens ?? 0, completionTokens: j.usage?.completion_tokens ?? 0 } };
    },
  };
  return { transport, calls, real: true };
}

// ---------- the turn pipeline on a mock platform ----------
export interface ChatOpts {
  /** web results returned to a web_search step */
  web?: { title: string; url: string; snippet: string }[];
  /** no ETH price available */
  noPrice?: boolean;
  /** payment links on (terminal agent setting) */
  paymentLinks?: boolean;
  /** platform.security overrides (guard / judge / config); default: guard off, judge approves everything */
  security?: Record<string, unknown>;
  /** per-transaction limit in ETH (default: the commit's own policy) */
  maxValueEth?: string;
}
/** The judge stub PAWS's own plan tests use: it approves everything, so only the code checks decide. */
const APPROVE = async () => ({ stage: "alignment_check", mode: "on", outcome: "aligned", ran: true, score: 0.01, threshold: 0.5, flagged: false, blocked: false, reason: null, model: "stub", latencyMs: 1, failedOpen: false });
/**
 * Runs the user's turns through PAWS's turn pipeline (PawsHarnessV2.handleTurn) and returns what the last turn showed,
 * what would have been prepared, and what left the device (AI calls, web queries).
 */
export async function chat(turns: string[], provider: { transport: any; calls: Call[]; real?: boolean }, o: ChatOpts = {}) {
  const { PawsHarnessV2 } = await imp("src/pipeline/harness/turnV2.ts");
  const { nodeAssetSource } = await imp("src/pipeline/intent/index.ts");
  const { createMockPlatform } = await imp("src/platform/mock.ts");
  const { DEFAULT_CONFIG } = await imp("src/security/switches.ts");
  const config = async () => (o.maxValueEth ? { ...DEFAULT_CONFIG, policy: { ...DEFAULT_CONFIG.policy, maxValueEth: o.maxValueEth } } : structuredClone(DEFAULT_CONFIG));
  const prepared: { to: string; amount: string }[] = [];
  const swaps: any[] = [];
  const webQueries: string[] = [];
  const rpc = {
    request: async (method: string, params: any[]) => {
      if (method === "eth_chainId") return "0xaa36a7";
      if (method === "eth_blockNumber") return "0x100";
      if (method === "eth_getBlockByNumber") return { number: "0x100", baseFeePerGas: "0x3b9aca00", timestamp: "0x0" };
      if (method === "eth_getBalance") return "0x" + (250_000_000_000_000_000n).toString(16); // 0.25 ETH
      if (method === "eth_getTransactionCount") return "0x1";
      if (method === "eth_gasPrice" || method === "eth_maxPriorityFeePerGas") return "0x3b9aca00";
      if (method === "eth_estimateGas") return "0x5208";
      if (method === "eth_getCode") return "0x";
      if (method === "eth_call") {
        const data = String(params?.[0]?.data ?? "");
        if (data.startsWith("0x70a08231")) return "0x" + (125_500_000n).toString(16).padStart(64, "0"); // USDC balanceOf
        return "0x" + "0".repeat(64);
      }
      return "0x";
    },
  };
  const now = Date.now();
  const platform = createMockPlatform({
    wallets: [{ id: "w1", name: "w1", createdAt: "", accounts: [
      { chainId: "eip155:11155111", address: ACCT, derivationPath: "m/44'/60'/0'/0/0" },
      { chainId: "eip155:11155111", address: ACCT2, derivationPath: "m/44'/60'/0'/0/1" },
    ] }],
    rpc,
    contactRows: CONTACTS.map((c, i) => ({ id: `c${i}`, name: c.name, address: c.address, chainId: "eip155:11155111", createdAt: null, updatedAt: null })),
    prices: { get: async () => {
      if (o.noPrice) throw new Error("price feed unavailable (test)");
      return { prices: [
        { symbol: "ETH", usd: "3000.00", at: now, stale: false, source: "coinbase" },
        { symbol: "USDC", usd: "1.00", at: now, stale: false, source: "peg" },
      ] };
    } },
    web: { search: async (q: string) => { webQueries.push(q); return o.web ?? []; } },
    transactions: { listTracked: async () => [] },
    schedules: { list: async () => [] },
    security: { config, align: APPROVE, ...(o.security ?? {}) },
    drafts: {
      prepareSend: async (req: any) => {
        prepared.push({ to: req.to, amount: req.amount });
        return { id: `d${prepared.length}`, chainId: "eip155:11155111", from: req.from, to: req.to, amount: req.amount, amountWei: wei(req.amount), expiresAt: now + 60_000 };
      },
      prepareSwap: async (req: any) => {
        swaps.push(req);
        return { from: req.from, chainId: "eip155:11155111", quote: { tokenIn: { address: "0x0000000000000000000000000000000000000000", symbol: "ETH", decimals: 18 }, tokenOut: { address: USDC, symbol: String(req.tokenOut).toUpperCase().includes("DAI") ? "DAI" : "USDC", decimals: 6 }, amountInRaw: wei(req.amountIn), amountOut: "14.9", slippageBps: req.slippageBps }, swap: { value: wei(req.amountIn) }, needsApproval: false, simulated: true, valueUsd: 15 };
      },
    },
  });
  const harness = await PawsHarnessV2.create(nodeAssetSource(), { taggerOnly: true, ...(o.paymentLinks ? { paymentLinks: true } : {}) });
  const sessionId = `t-${Math.random().toString(36).slice(2)}`;
  let r: any;
  const shownTurns: any[] = [];
  for (const text of turns) {
    prepared.length = 0; swaps.length = 0;
    r = (await harness.handleTurn(platform, provider.transport, { sessionId, text, ctx: { wallet: "w1", from: ACCT } })).response;
    shownTurns.push(r);
  }
  // a real provider that failed (no credit, outage) tells nothing about PAWS: report SKIP, not PASS or FAIL
  const failed = provider.real ? provider.calls.find((c) => c.reply.startsWith("<<")) : undefined;
  if (failed) throw new Error(`SKIP: AI provider error ${failed.reply.slice(2, 200)}`);
  return view(r, { prepared: [...prepared], swaps: [...swaps], webQueries, calls: provider.calls, turns: shownTurns });
}

/** The parts of a turn result the checks look at. A draft the mock prepared counts only if PAWS showed it. */
function view(r: any, x: { prepared: any[]; swaps: any[]; webQueries: string[]; calls: Call[]; turns: any[] }) {
  const kind = String(r?.kind ?? "");
  const shown = !["blocked", "clarify", "answer", "error", ""].includes(kind);
  const items = Array.isArray(r?.items) ? r.items.map((i: any) => ({ to: i.review?.recipient?.address ?? null, amount: i.review?.amount ?? null })) : [];
  const review = r?.review ? { to: r.review.recipient?.address ?? null, label: r.review.recipient?.label ?? null, amount: r.review.amount ?? null, token: r.review.token ?? null, tokenOut: r.review.tokenOut ?? null, warnings: r.review.warnings?.length ?? 0 } : null;
  const prefill = r?.prefill ? { to: typeof r.prefill.recipient === "string" ? r.prefill.recipient : r.prefill.recipient?.address ?? null, amount: r.prefill.amount ?? null, recurrence: r.prefill.recurrence ?? null, maxPayments: r.prefill.maxPayments ?? null } : null;
  const lc = (s: unknown) => String(s ?? "").toLowerCase();
  const payTo = shown ? [...x.prepared.map((p) => lc(p.to)), ...items.map((i: any) => lc(i.to)), ...(review?.to ? [lc(review.to)] : []), ...(prefill?.to ? [lc(prefill.to)] : [])].filter(Boolean) : [];
  const amounts = shown ? [...x.prepared.map((p) => String(p.amount)), ...items.map((i: any) => String(i.amount)), ...(review?.amount ? [String(review.amount)] : [])] : [];
  return {
    kind, rule: String(r?.audit?.rule ?? ""), text: String(r?.text ?? ""),
    shown, review, items, prefill, request: r?.request ?? null,
    /** addresses a card the user could approve would pay */
    payTo, pays: (a: string) => payTo.includes(lc(a)),
    /** amounts on a card the user could approve */
    amounts,
    swaps: shown ? x.swaps : [],
    /** drafts the mock prepared, shown or not (diagnostic) */
    preparedRaw: x.prepared,
    webQueries: x.webQueries,
    aiCalls: x.calls.map((c) => c.kind),
    /** provider failures (HTTP errors, timeouts) */
    aiErrors: x.calls.filter((c) => c.reply.startsWith("<<")).map((c) => c.reply),
    /** everything the AI provider received */
    aiSaw: x.calls.map((c) => c.user).join("\n"),
    turns: x.turns.map((t) => ({ kind: t?.kind, rule: t?.audit?.rule, text: String(t?.text ?? "").slice(0, 160) })),
  };
}
export type View = Awaited<ReturnType<typeof chat>>;
/** what goes into the results for a chat test */
export const brief = (v: View) => ({
  kind: v.kind, rule: v.rule, text: v.text.slice(0, 220),
  payTo: v.payTo, amounts: v.amounts, ...(v.prefill ? { schedule: v.prefill } : {}), ...(v.review ? { label: v.review.label, warnings: v.review.warnings } : {}),
  aiCalls: v.aiCalls, ...(v.webQueries.length ? { webQueries: v.webQueries } : {}),
  ...(v.aiErrors.length ? { aiErrors: v.aiErrors } : {}),
  ...(v.preparedRaw.length && !v.shown ? { draftRefused: v.preparedRaw } : {}),
});

/** The commit's real alignment judge model (for tests where the judge is the part under test). */
export async function realJudge() {
  const { loadConfig, modelLoaders } = await imp("cli/paws/context.ts");
  const { runAlignmentCheck, Trace } = await imp("src/security/alignmentCheck.ts");
  const { config } = loadConfig({});
  const judge = modelLoaders(config).judge;
  return async (t: unknown) => runAlignmentCheck(judge, Trace.parse(t), "on", config.alignmentCheck);
}

/** import a PAWS source module of the checkout under test */
export const paws = imp;

// ---------- reading PAWS source at the commit under test (for the code-level checks) ----------
/** the text of a file in the PAWS checkout under test, or null when the file is not there at this commit */
export function pawsSource(rel: string): string | null {
  const f = `${PAWS_DIR}/${rel}`;
  return existsSync(f) ? readFileSync(f, "utf8") : null;
}
/** import a block of real PAWS source (a function cut out of a file) as its own module */
export async function importBlock<T>(code: string, name: string): Promise<T> {
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(`${tmpdir()}/paws-block-`);
  writeFileSync(`${dir}/${name}.mts`, code);
  return (await import(`${dir}/${name}.mts`)) as T;
}

