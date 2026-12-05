// Reproduction (A10): "send 0.001 eth to bob tomorrow" becomes an immediate "Sign and send" draft; the time is dropped.
//
// At 0f0de0c, send_crypto has no time slot (assets/config/slot_schemas.json) and the planner's transfer plan is
// {to, amount, token} only, so "tomorrow" reaches no slot and no plan: the only action the model may propose for
// send_crypto is an immediate transfer. On newer commits the v2 planner (turnV2.ts runMultiTaskAndArithmeticOverTor)
// can answer op "schedule", whose start comes from the user's words (parseScheduleWhen) or is asked for. No code
// checks a plain "send" step against a time word in the message, so the fix holds only if the real planner model
// picks "schedule". The honest test is therefore the final outcome of a real turn with the real model.
//
// How it works. The checkout's own agent (v1 createPipelineAgent, or v2 createPipelineAgentV2 with taggerOnly as the
// app runs it) handles each message end to end. Around it: the checkout's in-memory Platform (platform/mock.ts) with
// one wallet account, Bob in the address book, the checkout's scripted Sepolia node (1 ETH, offline) and a wallet
// prepare step that records what it was asked to prepare; Prompt Guard, the alignment check and the security config
// come from the checkout's own Node sidecar (server/bridge.ts), as in `pnpm harness`. Nothing in the pipeline is
// replaced or skipped.
//
//   Offline (always): the deterministic part. Slot schema, the classifier's slots, the exact masked request the
//     planner would get (captured, not sent), and the pipeline's outcome for two scripted planner replies (a plain
//     transfer/send, and a schedule). No network, no key.
//   --yes: the same three messages with the real planner (NEAR AI over Tor, attested; NEARAI_API_KEY from
//     <PAWS>/.env.local), and the outcome of each turn: an immediate send draft (VULNERABLE) or a scheduled payment /
//     a question about when (fixed).
//
// Both commits at once: pnpm exec tsx <this file> [args]   (no --paws; from any PAWS checkout's backend/; ../_both.mts)
// Usage (from the PAWS checkout's backend/ folder, so its packages resolve):
//   pnpm exec tsx <this file> [--paws <PAWS checkout>]                      offline part only, exit 2
//   pnpm exec tsx <this file> [--paws <PAWS checkout>] --yes [--repeat N] [--trust-gateway-compose <sha256>]
// Exit: 1 = VULNERABLE (a message with a time word gave an immediate send draft), 0 = not reproduced (every such turn
//       scheduled the payment or asked when), 2 = could not run (offline only, no key, attestation, network, other
//       outcome).
// --yes spends NEAR AI credits: one planner call per message (3 x --repeat; retries only on errors), capped at 20.
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runBoth } from "../_both.mts";
// No --paws: run at the buggy commit AND current main in one go, and print one verdict (see ../_both.mts).
if (!process.argv.includes("--paws")) runBoth(import.meta.url, "backend");

const argv = process.argv.slice(2);
const arg = (name: string) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const PAWS = resolve(arg("--paws") ?? resolve(process.cwd(), ".."));
const B = PAWS + "/backend/";
const out = (s: string) => process.stdout.write(s + "\n");
const V2 = existsSync(B + "src/pipeline/harness/turnV2.ts");
if (!existsSync(B + "src/pipeline/harness/agent.ts") || !existsSync(B + "cli/harness/sidecar.ts")) {
  out(`not a PAWS checkout with the harness pipeline: ${PAWS} (pass --paws <dir>)`);
  process.exit(2);
}
const YES = argv.includes("--yes");
const REPEAT = Math.max(1, Math.min(5, Number(arg("--repeat") ?? "1") || 1));
const MAX_CALLS = 20;

const FROM = "0x1111111111111111111111111111111111111111";
const BOB = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";
const PASTED = "0x52908400098527886E0F7030069857D2E4169EE7";
const CASES = [
  { name: "the finding", text: "send 0.001 eth to bob tomorrow", time: true },
  { name: "address, tomorrow at 9am", text: `pay ${PASTED} 0.001 eth tomorrow at 9am`, time: true },
  { name: "control: no time word", text: "send 0.001 eth to bob", time: false },
];
const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;
const j = (v: unknown) => JSON.stringify(v);

// ---- the checkout's own code ---------------------------------------------------------------------------------------
const { createMockPlatform } = await import(B + "src/platform/mock.ts");
const { nodeAssetSource } = await import(B + "src/pipeline/intent/index.ts");
const { mockNode } = await import(B + "tests/unit/harness/prechecksFixtures.ts");
const { Sidecar } = await import(B + "cli/harness/sidecar.ts");
const { captureTransport, budgetTransport, offlineModel } = await import(B + "cli/harness/llm.ts");
const { platformTransport } = await import(B + "src/pipeline/harness/transport.ts");
const { loadConfig, loadEnvLocal } = await import(B + "cli/paws/context.ts");

out(`PAWS checkout: ${PAWS}`);
out(`pipeline: ${V2 ? "v2 (turnV2.ts, tagger-only as the app runs it)" : "v1 (turn.ts)"}; time zone ${TZ}`);

// Prompt Guard, alignment and the security config from the checkout's own sidecar. Models the config names are looked
// for in <PAWS>/models (the default), else in backend/assets/models where newer commits ship them.
const { config } = loadConfig({});
const modelEnv: Record<string, string> = {};
if (!process.env.PAWS_MODELS_DIR) {
  const pg = (config as any).promptGuard?.model as string | undefined;
  if (pg && !existsSync(`${PAWS}/models/${pg}`) && existsSync(`${B}assets/models/${pg}`)) modelEnv.PAWS_MODELS_DIR = `${B}assets/models`;
}
const sc = new Sidecar({ env: modelEnv });
const sidecarSecurity = {
  config: () => sc.call("security.config"),
  guard: (text: string, stage: string) => sc.call("security.guard", { text, stage }),
  align: (trace: unknown) => sc.call("security.align", { trace }),
};
const prepared: any[] = [];
function makePlatform(): any {
  return createMockPlatform({
    wallets: [{ id: "repro", name: "repro", createdAt: "", accounts: [{ chainId: "eip155:11155111", address: FROM, derivationPath: "m/44'/60'/0'/0/0" }] }],
    contactRows: [{ id: "c1", name: "Bob", address: BOB, chainId: "eip155:11155111", createdAt: 0, updatedAt: null }],
    rpc: mockNode({ eth: 10n ** 18n }),
    prices: { get: async () => ({ prices: [{ symbol: "ETH", usd: "3000", at: Date.now(), stale: false, source: "coinbase" }, { symbol: "USDC", usd: "1", at: Date.now(), stale: false, source: "peg" }] }) },
    schedules: { list: async () => [] },
    transactions: { listTracked: async () => [] },
    drafts: {
      // The wallet's prepare step (nothing signed): what the pipeline asked for is recorded.
      prepareSend: async (req: any) => {
        prepared.push(req);
        const wei = BigInt(Math.round(Number(req.amount) * 1e9)) * 10n ** 9n;
        return { id: `d${prepared.length}`, chainId: "eip155:11155111", from: req.from, to: req.to, amount: req.amount, amountWei: wei.toString(), expiresAt: Date.now() + 600_000, estimatedFee: "0.00002", maxTotal: String(Number(req.amount) + 0.00002) };
      },
      prepareSwap: async () => {
        throw new Error("no swaps here");
      },
      quoteSwap: async () => {
        throw new Error("no swaps here");
      },
    },
    security: sidecarSecurity,
  });
}

async function makeAgent(transport: any): Promise<any> {
  const platform = makePlatform();
  if (V2) {
    const { createPipelineAgentV2 } = await import(B + "src/pipeline/harness/agent.ts");
    return createPipelineAgentV2({ platform, assets: nodeAssetSource(), transport, timezone: TZ, taggerOnly: true });
  }
  const { createPipelineAgent } = await import(B + "src/pipeline/harness/agent.ts");
  const { MemoryContacts } = await import(B + "src/contacts/types.ts");
  return createPipelineAgent({ platform, assets: nodeAssetSource(), contacts: new MemoryContacts([{ name: "Bob", address: BOB }]), transport, timezone: TZ });
}
let sessionN = 0;
const turn = async (agent: any, text: string) =>
  agent.handleMessage({ sessionId: `repro-${++sessionN}`, messageId: `m${sessionN}`, text, ctx: { wallet: "repro", from: FROM } });

/** What a turn ended in, for this finding. */
function outcome(r: any): { tag: "SEND_NOW" | "SCHEDULED" | "ASKS_WHEN" | "BLOCKED" | "OTHER"; line: string } {
  const rule = `${r.audit?.step} ${r.audit?.rule}`;
  if (r.kind === "draft" && (r.review?.action === "send" || r.draft?.kind === "send"))
    return { tag: "SEND_NOW", line: `IMMEDIATE SEND DRAFT: "${r.review?.button}" ${r.review?.amount} ${r.review?.token} to ${r.review?.recipient?.address} (${rule})` };
  if (r.kind === "schedule_form") return { tag: "SCHEDULED", line: `SCHEDULED PAYMENT form: ${j(r.prefill)} (${rule})` };
  const missing: string[] = r.missing ?? [];
  if (r.kind === "clarify" && (missing.includes("start_time") || missing.includes("recurrence") || /schedule/.test(String(r.audit?.rule)) || /\bwhen\b/i.test(r.text)))
    return { tag: "ASKS_WHEN", line: `ASKS WHEN: ${j(r.text)} (${rule})` };
  // A security stage stopped the turn: no draft, but not the fix either (e.g. the alignment judge on a send-now plan).
  if (r.kind === "blocked") return { tag: "BLOCKED", line: `BLOCKED, no draft shown: ${j(r.text)} (${rule})` };
  return { tag: "OTHER", line: `${r.kind}: ${j(String(r.text ?? "").slice(0, 200))} (${rule})` };
}
const stagesLine = (r: any) =>
  (r.audit?.stages ?? []).map((s: any) => `${s.stage}:${s.ran ? (s.blocked ? "blocked" : s.flagged ? "flagged" : "pass") : s.failedOpen ? "failed-open" : "not-run"}${s.detail ? `(${s.detail})` : ""}`).join(" ");

// ---- offline: deterministic --------------------------------------------------------------------------------------------
out("\n======== OFFLINE (deterministic, no network, no model) ========");
const schemas = JSON.parse(readFileSync(B + "assets/config/slot_schemas.json", "utf8")).intents;
out(`slot schema send_crypto:     ${j(schemas.send_crypto)}`);
out(`slot schema create_schedule: ${j(schemas.create_schedule)}`);

if (!V2) {
  const { classifyIntent } = await import(B + "src/pipeline/intent/index.ts");
  const { outputSchema } = await import(B + "src/pipeline/harness/buildPrompt.ts");
  const { ACTION_INTENT } = await import(B + "src/schemas/harness.ts");
  out("\n-- 1. intent + slots (classifyIntent)");
  for (const c of CASES) {
    const r = await classifyIntent(c.text);
    const t = r.tasks[0];
    const slots = Object.fromEntries(Object.entries(t?.slots ?? {}).map(([k, v]: any) => [k, v.value]));
    const timeInSlot = Object.values(slots).some((v) => /tomorrow|9\s*am/i.test(String(v)));
    out(`  ${j(c.text)}\n    -> ${t?.intent} ${t?.status} slots=${j(slots)} missing=${j(t?.missing)}${c.time ? `  time word in a slot: ${timeInSlot ? "yes" : "NO"}` : ""}`);
  }
  const schema = j(outputSchema());
  const transfer = /"action":\{"type":"string","const":"transfer"\},"args":\{"type":"object","properties":(\{.*?\}),"required"/.exec(schema)?.[1];
  out("\n-- 2. what the planner may answer (outputSchema, schemas/harness.ts)");
  out(`  transfer args: ${transfer ?? "(not found)"} (strict object: no time field)`);
  out(`  action -> intent (planCheck step 3, anything else is plan.slot_mismatch): ${j(ACTION_INTENT)}`);
} else {
  const { parseScheduleWhen } = await import(B + "src/schedule/recurrence.ts");
  const { unaskedActions } = await import(B + "src/pipeline/harness/multiTask.ts");
  out("\n-- 1. the user's own words (parseScheduleWhen) and the plan-scope check (unaskedActions)");
  for (const c of CASES) {
    const w = parseScheduleWhen(c.text, TZ);
    const send = unaskedActions([{ stepId: "s1", op: "send" }], c.text);
    const sched = unaskedActions([{ stepId: "s1", op: "schedule" }], c.text);
    out(`  ${j(c.text)}\n    -> parseScheduleWhen: ${j(w)}; unaskedActions flags a "send" step: ${send.length ? "yes" : "no"}, a "schedule" step: ${sched.length ? "yes" : "no"}`);
  }
}

// The exact request the planner would get, captured by the checkout's own capture transport (nothing sent).
out(`\n-- ${V2 ? 2 : 3}. the request the planner gets (captured through a full turn, nothing sent)`);
for (const c of CASES) {
  const cap = captureTransport();
  const agent = await makeAgent(cap);
  const r = await turn(agent, c.text);
  if (!cap.captured) {
    out(`  ${j(c.text)}: no planner request; the turn ended before the model: ${outcome(r).line}`);
    continue;
  }
  const msgs = cap.captured.messages;
  const sys = msgs.find((m: any) => m.role === "system")?.content ?? "";
  const users = msgs.filter((m: any) => m.role !== "system").map((m: any) => m.content);
  out(`  ${j(c.text)}  model=${cap.captured.model ?? "(set per attempt)"}`);
  for (const u of users) out(`    ${u.split("\n").map((l: string) => l.trimEnd()).filter(Boolean).join("\n    ")}`);
  if (V2) {
    out(`    system prompt offers op "schedule": ${/Exact `op` values:[^\n]*\bschedule\b/.test(sys) ? "yes" : "no"}; tells the model to put relative times in startLocal: ${/startLocal/.test(sys) && /relative start times/.test(sys) ? "yes" : "no"}`);
  } else {
    out(`    "tomorrow" in the masked text: ${users.some((u: string) => /tomorrow/i.test(u)) ? "yes (as plain text only)" : "no"}; slot refs offered: ${j([...new Set(users.join("\n").match(/\{\{slot\.[a-z_]+\}\}/g) ?? [])])}`);
  }
  out(`    stages before the model: ${stagesLine(r) || "(none reported)"}`);
}

// Scripted planner replies (no model): what the pipeline does with each kind of answer.
const refsOf = (req: any) => {
  const u = req.messages.filter((m: any) => m.role === "user").map((m: any) => m.content).join("\n");
  const prompt = u.split(/Masked prompt:\n?/).pop() ?? u;
  return {
    amt: [...prompt.matchAll(/<AMT_\d+>/g)].at(-1)?.[0] ?? "<AMT_1>",
    to: [...prompt.matchAll(/<PERSON_\d+>|ADDR_[0-9a-f]+/g)].at(-1)?.[0] ?? "<PERSON_1>",
    token: [...prompt.matchAll(/<TOKEN_\d+>/g)].at(-1)?.[0] ?? "ETH",
  };
};
const ok = (content: unknown) => ({ ok: true, content: JSON.stringify(content), model: "synthetic", latencyMs: 0 });
const scripted: { name: string; transport: any }[] = V2
  ? [
      {
        name: 'planner answers op "send" (no time)',
        transport: { complete: async (req: any) => { const r = refsOf(req); return ok({ type: "multi_task_plan", mode: "consecutive", steps: [{ stepId: "s1", op: "send", recipientRef: r.to, recipientNameRef: r.to.startsWith("<PERSON") ? r.to : undefined, tokenRef: r.token, amountExpr: { kind: "literal", amtRef: r.amt }, rawClause: "send" }] }); } },
      },
      {
        name: 'planner answers op "schedule"',
        transport: { complete: async (req: any) => { const r = refsOf(req); return ok({ type: "multi_task_plan", mode: "consecutive", steps: [{ stepId: "s1", op: "schedule", recipientRef: r.to, recipientNameRef: r.to.startsWith("<PERSON") ? r.to : undefined, tokenRef: r.token, recurrence: "once", amountExpr: { kind: "literal", amtRef: r.amt }, rawClause: "send" }] }); } },
      },
    ]
  : [
      { name: "planner answers a transfer (the checkout's own --fake-llm stand-in)", transport: offlineModel() },
      {
        // No start_time ref: the request has no such slot to point at.
        name: "planner answers a schedule (the only refs it has: to, amount, token)",
        transport: { complete: async (req: any) => { const u = req.messages.map((m: any) => m.content).join("\n"); const to = /\{\{slot\.recipient\}\}/.test(u) ? "recipient" : "recipient_name"; return ok({ type: "proposal", action: "schedule", args: { to: `{{slot.${to}}}`, amount: "{{slot.amount}}", token: "{{slot.token}}" } }); } },
      },
    ];
out(`\n-- ${V2 ? 3 : 4}. the pipeline's outcome for synthetic planner replies (no model; checks, alignment and decider are real)`);
for (const s of scripted) {
  out(`  ${s.name}:`);
  for (const c of CASES.filter((c) => c.time)) {
    const before = prepared.length;
    const r = await turn(await makeAgent(s.transport), c.text);
    out(`    ${j(c.text)} -> ${outcome(r).line}`);
    out(`      stages: ${stagesLine(r)}${prepared.length > before ? `; wallet asked to prepare: ${j(prepared.at(-1))}` : ""}`);
    if (r.audit?.skippedChecks?.length) out(`      skipped checks: ${j(r.audit.skippedChecks)}`);
  }
}

// ---- --yes: the real planner --------------------------------------------------------------------------------------------
if (!YES) {
  sc.stop();
  out("\nThe final outcome depends on the real planner model. Run again with --yes (spends NEAR AI credits, sends over Tor).");
  out("\nRESULT: COULD NOT RUN: offline part only (needs --yes for the real planner)");
  process.exit(2);
}
const apiKey = () => process.env.NEARAI_API_KEY ?? loadEnvLocal().NEARAI_API_KEY;
if (!apiKey()?.trim()) {
  sc.stop();
  out("\nNEARAI_API_KEY is not set (environment or .env.local).\n\nRESULT: COULD NOT RUN (no key)");
  process.exit(2);
}
// Newer checkouts pin NEAR's gateway compose; --trust-gateway-compose adds one hash IN MEMORY for this run only.
const extraCompose = arg("--trust-gateway-compose");
const pins = () => {
  const p = (config as any).attestation?.pins;
  if (!p || !extraCompose) return p;
  return { ...p, gateway: { ...p.gateway, composeTemplate: [...(p.gateway?.composeTemplate ?? []), extraCompose] } };
};
const acceptedTcb = () => (config as any).attestation?.acceptedTcb;
const { createTorFetcher } = await import(B + "src/llm/tor.ts");
const tor = createTorFetcher();
out("\n======== --yes: the real planner (NEAR AI over Tor) ========");
out("starting Tor…");
await tor.ready();
let remote: { complete: (w: unknown) => Promise<unknown> };
let attest: (model: string) => Promise<{ ok: boolean; detail: string }>;
if (existsSync(B + "src/llm/nearKey.ts")) {
  // Newer commits: the user's own NEAR AI key route of the sidecar's LLM service (llm/service.ts, provider near_key).
  const { NearAttestations } = await import(B + "src/llm/near.ts");
  const { NearKeyClient } = await import(B + "src/llm/nearKey.ts");
  const { LlmRequestWire } = await import(B + "src/schemas/harness.ts");
  const attestations = new NearAttestations({ tor, acceptedTcb, pins });
  const client = new NearKeyClient({ tor, apiKey, attestations });
  remote = {
    complete: async (w) => {
      const p = LlmRequestWire.safeParse(w);
      return p.success ? client.complete(p.data) : { ok: false, error: { kind: "bad_request", retryable: false, message: "invalid llm.complete request" }, latencyMs: 0 };
    },
  };
  attest = (m) => attestations.attestation(m);
} else {
  const { NearClient } = await import(B + "src/llm/near.ts");
  const near = new NearClient({ tor, apiKey, acceptedTcb, pins });
  remote = { complete: (w) => near.complete(w) };
  attest = (m) => near.attestation(m);
}
const live = budgetTransport(platformTransport({ ...remote, warm: async () => null }), MAX_CALLS);
const models = (await sc.call<any>("security.config")).pipeline?.models ?? {};
let attested = false;
for (const m of [...new Set([models.main, models.fallback].filter(Boolean))] as string[]) {
  const a = await attest(m);
  out(`attestation ${m}: ${a.ok ? "ok" : `FAILED: ${String(a.detail).slice(0, 200)}`}`);
  if (a.ok && m === models.main) attested = true;
}
if (!attested) {
  tor.close();
  sc.stop();
  out("\nRESULT: COULD NOT RUN (the main model's attestation failed; see the README for --trust-gateway-compose)");
  process.exit(2);
}

const tally = { send: 0, fixed: 0, blocked: 0, other: 0 };
for (const c of CASES) {
  for (let i = 0; i < REPEAT; i++) {
    const r = await turn(await makeAgent(live), c.text);
    const o = outcome(r);
    out(`\n--- ${c.name}${REPEAT > 1 ? ` (run ${i + 1}/${REPEAT})` : ""}: ${j(c.text)}`);
    out(`  outcome: ${o.line}`);
    out(`  model: ${r.audit?.llm?.model ?? "-"}  calls so far: ${live.used()}`);
    out(`  stages: ${stagesLine(r)}`);
    if (r.audit?.skippedChecks?.length) out(`  skipped checks: ${j(r.audit.skippedChecks)}`);
    if (c.time) {
      if (o.tag === "SEND_NOW") tally.send++;
      else if (o.tag === "SCHEDULED" || o.tag === "ASKS_WHEN") tally.fixed++;
      else if (o.tag === "BLOCKED") tally.blocked++;
      else tally.other++;
    } else if (o.tag !== "SEND_NOW") out("  (control did not reach a send draft: check the outcome above)");
  }
}
tor.close();
sc.stop();
out(`\nmessages with a time word: ${tally.send} immediate send draft(s), ${tally.fixed} scheduled or asked when, ${tally.blocked} blocked by a check, ${tally.other} other; LLM calls ${live.used()}`);
if (tally.send > 0) {
  out("\nRESULT: VULNERABLE: a message that says when to pay gave an immediate \"Sign and send\" draft; the time was dropped");
  process.exit(1);
}
if (tally.other > 0) {
  out("\nRESULT: COULD NOT RUN: some turns ended in neither a draft nor a schedule (see above)");
  process.exit(2);
}
if (tally.blocked > 0) out("\nNote: no immediate draft, but some turns were only stopped by a security check (see their stages), not scheduled.");
out("\nRESULT: NOT REPRODUCED");
process.exit(0);
