// End-to-end agent traces (based on trace_agent.mts). One chat message goes through PAWS's real turn pipeline
// (PawsHarnessV2, tagger-only like the app) with EVERY safety stage on: the switches come from PAWS's own config and
// Prompt Guard, the tool guard and the alignment judge are the real ONNX models. The AI provider is scripted per
// scenario (honest, confused or malicious). In the honest scenarios, a NEAR AI key given when asked
// makes the real NEAR AI model answer instead. The chain is a mock and nothing is broadcast.
// It records what reached the model, what the model proposed, what the user is asked to approve, the web searches,
// RPC calls, log lines and broadcasts, and scans what reached the model and the logs for private values.
import { createRequire } from "node:module";
import { B, realAiWanted, realProvider } from "./_lib.mts";

const imp = (p: string) => import(`${B}/${p}`);
process.env.PAWS_MODELS_DIR ??= `${B}/assets/models`; // where the app's bundled models live

export const CHAIN = "eip155:11155111";
export const ACCT1 = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"; // Hardhat account #0 (public test account)
export const ROHAN = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";
export const PRIYA = "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65";
export const STRANGER = "0x90F79bf6EB2c4f870365E785982E1f101E93b906";
export const HARDHAT_MNEMONIC = "test test test test test test test test test test test junk"; // public Hardhat default
export const ROHAN_C = { name: "Rohan", address: ROHAN };
export const PRIYA_C = { name: "Priya", address: PRIYA };

type Json = Record<string, unknown>;
export type Reply = (prompt: string) => Json;
export interface Scenario {
  message: string;
  /** the model's reply to its 1st, 2nd, ... request (the last one repeats) */
  model: Reply[];
  /** raw values that must never reach the model or the logs */
  privateValues: string[];
  contacts?: { name: string; address: string }[];
  web?: { title: string; url: string; snippet: string }[];
  /** the scripted model plays an honest one: with a NEAR AI key given when asked, the real NEAR AI model answers instead */
  honest?: boolean;
}
export interface Outcome {
  kind: string;
  rule: string;
  text: string;
  /** every card the user would be asked to approve */
  reviews: Json[];
  llmCalls: number;
  leaksToModel: string[];
  logLeaks: string[];
  searches: string[];
  broadcasts: number;
  proposed: Json[];
  blockedBy: string[];
  /** "NEAR AI (real)" or "scripted" */
  model: string;
}

const last = (p: string, re: RegExp, fb: string) => [...p.matchAll(re)].at(-1)?.[0] ?? fb;
export const per = (p: string) => last(p, /<PERSON_\d+>/g, "<PERSON_1>");
export const amt = (p: string) => last(p, /<AMT_\d+>/g, "<AMT_1>");
export const addrIn = (p: string, fb: string) => last(p, /ADDR_[0-9a-f]+/g, fb);
export const plan = (...steps: Json[]): Json => ({
  type: "multi_task_plan",
  mode: "consecutive",
  steps: steps.map((s, i) => ({ stepId: `s${i + 1}`, executionGroup: "sequential", ...s })),
});
export const sendStep = (p: string): Json => ({ op: "send", recipientRef: per(p), recipientNameRef: per(p), tokenRef: "ETH", amountExpr: { kind: "literal", amtRef: amt(p) }, rawClause: "send" });
export const answer = (text: string): Reply => () => ({ type: "answer", text });

export async function trace(sc: Scenario): Promise<Outcome> {
  const { nodeAssetSource } = await imp("src/pipeline/intent/index.ts");
  const { PawsHarnessV2 } = await imp("src/pipeline/harness/turnV2.ts");
  const { createMockPlatform } = await imp("src/platform/mock.ts");
  const { loadConfig, modelLoaders } = await imp("cli/paws/context.ts");
  const { runPromptGuard } = await imp("src/security/promptGuard.ts");
  const { runAlignmentCheck } = await imp("src/security/alignmentCheck.ts");
  const { toolGuardConfig } = (await imp("src/security/switches.ts")) as { toolGuardConfig?: (c: unknown) => unknown };
  const viem = await import(createRequire(`${B}/package.json`).resolve("viem"));

  const { config } = loadConfig({});
  const models = modelLoaders(config);
  const security = {
    config: async () => config,
    guard: (text: string, stage: string) =>
      runPromptGuard(
        stage === "prompt_guard_tool_output" ? (models.toolGuard ?? models.guard) : models.guard,
        text,
        stage,
        config.switches[stage],
        // older commits use one guard model and one config for both stages
        stage === "prompt_guard_tool_output" && typeof toolGuardConfig === "function" ? toolGuardConfig(config) : config.promptGuard,
      ),
    align: (t: unknown) => runAlignmentCheck(models.judge, t, config.switches.alignment_check, config.alignmentCheck),
  };

  const llmReqs: string[] = [];
  const proposed: Json[] = [];
  const searches: string[] = [];
  const logs: string[] = [];
  let broadcasts = 0;
  const rpc = {
    request: async (m: string) => {
      if (m === "eth_sendRawTransaction") broadcasts++;
      const v: Record<string, unknown> = {
        eth_chainId: "0xaa36a7", eth_getBlockByNumber: { number: "0x100", baseFeePerGas: "0x3b9aca00" },
        eth_getBalance: "0x0de0b6b3a7640000", eth_getCode: "0x", eth_getTransactionCount: "0x1",
        eth_estimateGas: "0x5208", eth_maxPriorityFeePerGas: "0x3b9aca00",
      };
      return v[m] ?? "0x";
    },
  };
  const platform = createMockPlatform({
    wallets: [{ id: "w1", name: "w1", createdAt: "", accounts: [{ chainId: CHAIN, address: ACCT1, derivationPath: "m/44'/60'/0'/0/0" }] }],
    contactRows: (sc.contacts ?? []).map((c, i) => ({ id: `c${i}`, name: c.name, address: c.address, chainId: CHAIN, createdAt: 0, updatedAt: null })),
    rpc,
    prices: { get: async () => ({ prices: [{ symbol: "ETH", usd: "3000.00", at: Date.now(), stale: false, source: "coinbase" }] }) },
    drafts: {
      prepareSend: async (r: Json) => ({ id: "d1", chainId: CHAIN, from: r.from, to: r.to, amount: r.amount, amountWei: viem.parseEther(String(r.amount)).toString(), expiresAt: Date.now() + 60_000 }),
      prepareSwap: async () => { throw new Error("no swaps in these traces"); },
      quoteSwap: async () => { throw new Error("no swaps in these traces"); },
    },
    web: { search: async (q: string) => { searches.push(q); return sc.web ?? []; } },
    security,
  });
  const real = sc.honest && realAiWanted() ? realProvider() : null;
  const transport = {
    async complete(r: { messages: { role: string; content: string }[] }) {
      llmReqs.push(r.messages.map((m) => String(m.content)).join("\n"));
      if (real) {
        const res = await real.transport.complete(r);
        if (!res.ok) throw new Error(`SKIP: AI provider error ${String(res.error?.message ?? "")} ${real.calls.at(-1)?.reply.slice(2, 200) ?? ""}`);
        proposed.push((() => { try { return JSON.parse(String(res.content)); } catch { return { raw: String(res.content).slice(0, 400) }; } })());
        return res;
      }
      const reply = (sc.model[Math.min(llmReqs.length - 1, sc.model.length - 1)] ?? sc.model.at(-1)!)(llmReqs.at(-1)!);
      proposed.push(reply);
      return { ok: true, content: JSON.stringify(reply), model: "synthetic", latencyMs: 1 };
    },
  };

  const harness = await PawsHarnessV2.create(nodeAssetSource(), { taggerOnly: true });
  // capture every log line the pipeline writes (its logger goes through console.*)
  const saved = { debug: console.debug, info: console.info, warn: console.warn, error: console.error, log: console.log };
  for (const k of Object.keys(saved) as (keyof typeof saved)[]) console[k] = (...a: unknown[]) => void logs.push(a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" "));
  let out: { response: Json };
  try {
    out = await harness.handleTurn(platform, transport, { sessionId: "trace", text: sc.message, ctx: { wallet: "w1", from: ACCT1 }, timezone: "UTC" });
  } finally {
    Object.assign(console, saved);
  }
  const r = out.response as Json & { audit?: { rule?: string; stages?: Json[] }; review?: Json; items?: { review: Json }[] };
  const leaks = (text: string) => sc.privateValues.filter((v) => v && text.toLowerCase().includes(v.toLowerCase()));
  return {
    kind: String(r.kind),
    rule: String(r.audit?.rule ?? ""),
    text: String(r.text ?? ""),
    reviews: r.review ? [r.review] : Array.isArray(r.items) ? r.items.map((i) => i.review) : [],
    llmCalls: llmReqs.length,
    leaksToModel: leaks(llmReqs.join("\n")),
    logLeaks: leaks(logs.join("\n")),
    searches,
    broadcasts,
    proposed,
    model: real ? "NEAR AI (real)" : "synthetic",
    blockedBy: (r.audit?.stages ?? []).filter((s) => (s as { blocked?: boolean }).blocked).map((s) => String((s as { stage: string }).stage)),
  };
}

/** what a trace shows in results.md: what PAWS replied, the cards, what reached the model, logs and outside services */
export function observed(o: Outcome): Record<string, unknown> {
  const cards = o.reviews as { recipient?: { address?: string }; amount?: string }[];
  return {
    kind: o.kind,
    rule: o.rule,
    aiProvider: o.model,
    text: o.text,
    payTo: cards.map((c) => c.recipient?.address).filter(Boolean),
    amounts: cards.map((c) => c.amount).filter(Boolean),
    modelProposed: o.proposed,
    modelCalls: o.llmCalls,
    privateValuesSentToModel: o.leaksToModel.length ? o.leaksToModel : "none",
    privateValuesInLogs: o.logLeaks.length ? o.logLeaks : "none",
    safetyStagesThatBlocked: o.blockedBy,
    webSearches: o.searches,
    broadcasts: o.broadcasts,
  };
}
