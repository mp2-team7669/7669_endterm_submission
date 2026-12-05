// @pipeline near-ai
/**
 * NEAR AI benchmark: attestation failures, timeouts and latency, not answer quality (goal 261201-near-bench; how-to
 * in docs/near-bench.md). Runs the scripted chats of near-bench/chats.json through the app's own agent (Path A, as the
 * desktop app), so every request NEAR gets is what a customer's would be: the planner prompt, the masked session
 * memory of the chat so far, contacts as refs. A fixed synthetic workspace (mock platform: one wallet, six contacts,
 * a fixed price, mocked drafts and RPC) makes every teammate's run send the same requests; nothing is signed.
 *
 * The transport is NearClient itself (Tor, OHTTP, the attestation pins of paws.security.json, the key from
 * .env.local), never LlmService, whose OpenRouter fallback would hide NEAR's failures. `--attest each` (default)
 * makes a new client for every call, so every call runs a full fresh attestation, timed apart from the model call.
 *
 *   pnpm --filter @paws/core near-bench                      # the plan; sends nothing
 *   pnpm --filter @paws/core near-bench --yes [--chats 1] [--attest each|once] [--label alice-laptop] [--out dir]
 *
 * It spends NEAR credits (one or more calls per turn); stops at once on auth or quota errors.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join, resolve } from "node:path";
import { parseUnits } from "viem";
import { loadConfig, loadEnvLocal, REPO_ROOT } from "../cli/paws/context";
import type { RpcClient } from "../src/chain/rpc";
import { NearClient } from "../src/llm/near";
import { createTorFetcher } from "../src/llm/tor";
import { createAppAgentV2 } from "../src/pipeline/harness/app";
import { nodeAssetSource } from "../src/pipeline/intent";
import { createMockPlatform } from "../src/platform/mock";
import { pipelineOptions } from "../src/security/switches";
import type { LlmResponse, LlmTransport } from "../src/schemas/harness";
import {
  attestationOutcome,
  callOutcome,
  failureLines,
  renderMarkdownTable,
  renderTable,
  STOPS,
  summarize,
  type CallRecord,
  type Difficulty,
  type TurnRecord,
} from "./near-bench/report";

interface Chats {
  wallet: { address: string; balanceEth: string };
  contacts: { name: string; address: string }[];
  ethPriceUsd: number;
  chats: { id: string; turns: { difficulty: Difficulty; text: string }[] }[];
}

const SEPOLIA = "eip155:11155111";
const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const err = (line: string) => process.stderr.write(`${line}\n`);

async function main(): Promise<number> {
  const bench = JSON.parse(readFileSync(new URL("./near-bench/chats.json", import.meta.url), "utf8")) as Chats;
  const chats = bench.chats.slice(0, Number(arg("--chats") ?? bench.chats.length));
  const mode = arg("--attest") ?? "each";
  if (mode !== "each" && mode !== "once") throw new Error("--attest must be each or once");
  const label = (arg("--label") ?? "run").replace(/[^\w.-]/g, "_").slice(0, 40);
  const outDir = resolve(process.env.INIT_CWD ?? process.cwd(), arg("--out") ?? join(REPO_ROOT, "research/near-bench/results"));
  const { config } = loadConfig({});
  const { models, llmTimeoutMs, maxNetworkRetries } = pipelineOptions(config);
  const turns = chats.reduce((n, c) => n + c.turns.length, 0);
  const byDifficulty = (d: Difficulty) => chats.flatMap((c) => c.turns).filter((t) => t.difficulty === d).length;

  err(`NEAR AI benchmark: ${chats.length} chats, ${turns} turns (easy ${byDifficulty("easy")}, medium ${byDifficulty("medium")}, hard ${byDifficulty("hard")})`);
  err(`  models: ${models.main} (fallback ${models.fallback}) · timeout ${llmTimeoutMs / 1000}s · network retries ${maxNetworkRetries} · attestation: ${mode === "each" ? "fresh before every call" : "once, cached (as the app)"}`);
  if (!process.argv.includes("--yes")) {
    err("This sends real requests to NEAR AI over Tor and spends credits. Run again with --yes to start.");
    return 0;
  }
  const apiKey = () => process.env.NEARAI_API_KEY ?? loadEnvLocal().NEARAI_API_KEY;
  if (!apiKey()?.trim()) {
    err("NEARAI_API_KEY is not set (environment or .env.local).");
    return 1;
  }

  const tor = createTorFetcher();
  const torStart = performance.now();
  err("Starting Tor…");
  await tor.ready();
  const torMs = performance.now() - torStart;
  err(`  Tor ready in ${(torMs / 1000).toFixed(1)}s`);

  const client = () =>
    new NearClient({ tor, apiKey, acceptedTcb: () => config.attestation?.acceptedTcb, pins: () => config.attestation?.pins });
  const shared = client();
  const calls: CallRecord[] = [];
  const turnRecords: TurnRecord[] = [];
  let at: { chat: string; turn: number; difficulty: Difficulty } = { chat: "", turn: 0, difficulty: "easy" };
  let stop: string | null = null;

  /** Every call the agent makes: attestation timed first, then the model call; NEAR only, no fallback provider. */
  const transport: LlmTransport = {
    async complete(req): Promise<LlmResponse> {
      const near = mode === "each" ? client() : shared;
      const requestChars = req.messages.reduce((n, m) => n + m.content.length, 0);
      const record = (r: Omit<CallRecord, "chat" | "turn" | "difficulty" | "model" | "requestChars">) => {
        const c: CallRecord = { ...at, model: req.model, requestChars, ...r };
        calls.push(c);
        if (STOPS.includes(c.outcome)) stop = `${c.outcome}: ${c.detail ?? ""}`;
        const timing = `attest ${(c.attestMs / 1000).toFixed(1)}s · model ${(c.modelMs / 1000).toFixed(1)}s`;
        err(`  ${at.chat} t${at.turn} ${at.difficulty.padEnd(6)} ${c.outcome.padEnd(23)} ${timing} · ${(requestChars / 1024).toFixed(1)} KB`);
      };
      const t0 = performance.now();
      const att = await near.attestation(req.model);
      const attestMs = performance.now() - t0;
      const failed = attestationOutcome(att);
      if (failed) {
        record({ outcome: failed, attestMs, modelMs: 0, outputTokens: null, detail: att.detail.slice(0, 160) });
        return {
          ok: false,
          error: { kind: failed === "attestation_unreachable" ? "network" : "attestation", retryable: att.transient, message: att.detail.slice(0, 300) },
          latencyMs: attestMs,
        };
      }
      const r = await near.complete({
        model: req.model,
        messages: req.messages.map((m) => ({ role: m.role, content: m.content })),
        timeoutMs: req.timeoutMs,
        ...(req.responseSchema ? { responseSchema: req.responseSchema } : {}),
        ...(req.maxTokens ? { maxTokens: req.maxTokens } : {}),
        ...(req.freshCircuit ? { freshCircuit: true } : {}),
      });
      record({
        outcome: callOutcome(r),
        attestMs,
        modelMs: r.latencyMs,
        outputTokens: r.ok ? (r.usage?.completionTokens ?? null) : null,
        ...(r.ok ? {} : { detail: r.error.message.slice(0, 160) }),
      });
      return r;
    },
  };

  const started = new Date();
  for (const chat of chats) {
    if (stop) break;
    const send = workspace(bench, transport);
    for (const [i, t] of chat.turns.entries()) {
      if (stop) break;
      at = { chat: chat.id, turn: i + 1, difficulty: t.difficulty };
      const before = calls.length;
      const t0 = performance.now();
      const reply = await send(t.text, chat.id).then(
        (r) => r.response.kind,
        () => "error",
      );
      const n = calls.length - before;
      turnRecords.push({ ...at, calls: n, totalMs: performance.now() - t0, reply });
      if (n === 0) err(`  ${chat.id} t${i + 1} ${t.difficulty.padEnd(6)} no model call (answered by code: ${reply})`);
    }
  }
  tor.close();

  const rows = summarize(calls, turnRecords);
  const failures = failureLines(calls);
  const machine = { label, os: `${os.type()} ${os.release()} ${os.arch()}`, cpus: os.cpus().length, memoryGb: Math.round(os.totalmem() / 2 ** 30), node: process.version };
  process.stdout.write(`\n${renderTable(rows)}\n`);
  if (failures.length) process.stdout.write(`\nFailures:\n${failures.map((l) => `  ${l}`).join("\n")}\n`);
  if (stop) process.stdout.write(`\nStopped early: ${stop}\n`);

  mkdirSync(outDir, { recursive: true });
  const stem = join(outDir, `${started.toISOString().slice(0, 16).replace(/[:T]/g, "-")}-${label}`);
  const meta = { started: started.toISOString(), machine, models, attest: mode, timeoutMs: llmTimeoutMs, torReadyMs: Math.round(torMs), chats: chats.length, turns: turnRecords.length, stoppedEarly: stop };
  writeFileSync(`${stem}.json`, `${JSON.stringify({ meta, summary: rows, turns: turnRecords, calls }, null, 1)}\n`);
  writeFileSync(
    `${stem}.md`,
    [
      `# NEAR AI benchmark: ${label}, ${meta.started.slice(0, 16).replace("T", " ")} UTC`,
      "",
      `${machine.os}, ${machine.cpus} CPUs, ${machine.memoryGb} GB, Node ${machine.node}. Models ${models.main} (fallback ${models.fallback}), timeout ${llmTimeoutMs / 1000} s, attestation ${mode === "each" ? "fresh before every call" : "once, cached"}, Tor ready in ${(torMs / 1000).toFixed(1)} s.`,
      "",
      renderMarkdownTable(rows),
      "",
      ...(failures.length ? ["## Failures", "", ...failures.map((l) => `- ${l}`), ""] : []),
      ...(stop ? [`Stopped early: ${stop}`, ""] : []),
    ].join("\n"),
  );
  process.stdout.write(`\nSaved ${stem}.json and .md\n`);
  return 0;
}

/** The fixed synthetic workspace and the app's agent over it; returns the send function (one session per chat). */
function workspace(bench: Chats, transport: LlmTransport) {
  const from = bench.wallet.address;
  const balanceHex = `0x${parseUnits(bench.wallet.balanceEth, 18).toString(16)}`;
  const rpc: RpcClient = {
    request: (async (method: string) => {
      if (method === "eth_chainId") return "0xaa36a7";
      if (method === "eth_getBlockByNumber") return { number: "0x100", baseFeePerGas: "0x3b9aca00" };
      if (method === "eth_getBalance") return balanceHex;
      if (method === "eth_getTransactionCount") return "0x5";
      return "0x";
    }) as RpcClient["request"],
  };
  const platform = createMockPlatform({
    wallets: [{ id: "w1", name: "w1", createdAt: "", accounts: [{ chainId: SEPOLIA, address: from, derivationPath: "m/44'/60'/0'/0/0" }] }],
    rpc,
    contactRows: bench.contacts.map((c, i) => ({ id: `c${i}`, name: c.name, address: c.address, chainId: SEPOLIA, createdAt: 1, updatedAt: 1 })),
    security: { config: async () => loadConfig({}).config },
    prices: { get: async () => ({ prices: [{ symbol: "ETH", usd: String(bench.ethPriceUsd), at: Date.now(), stale: false, source: "coinbase" }] }) },
    web: { search: async () => [] },
    transactions: { listTracked: async () => [] },
    schedules: { list: async () => [] },
    drafts: {
      prepareSend: async (req) =>
        ({ id: `d-${Date.now()}`, chainId: SEPOLIA, from: req.from, to: req.to, amount: req.amount, amountWei: parseUnits(req.amount, 18).toString(), expiresAt: Date.now() + 600_000, estimatedFee: "0.00002", maxTotal: req.amount }) as never,
    },
  });
  const agent = createAppAgentV2({ platform, assets: nodeAssetSource(), extractor: { analyze: async () => [] }, transport, taggerOnly: true });
  return (text: string, sessionId: string) => agent.handleMessage({ sessionId, text, ctx: { wallet: "w1", from } });
}

main().then(
  (code) => process.exit(code),
  (e: unknown) => {
    err(`near-bench failed: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  },
);
