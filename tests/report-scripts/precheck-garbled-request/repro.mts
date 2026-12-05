// Reproduction (D11): after a precheck question, the request sent to the LLM is garbled and an unknown name goes
// unmasked.
//
// Conversation: "send 0.001 to alice" -> the app asks which token -> "eth" -> alice is not a saved contact, the
// precheck asks for her address -> the user pastes it. Every slot keeps its position as a character range in the
// message it came from. At 0f0de0c the precheck question saves the pending request with only the FIRST message
// (turn.ts:395-399, pendingFromTask gets messages[0].text) while keeping the token slot, whose range (0-3) belongs to
// "eth". When the request completes, the ranges are applied to the first message: characters 0-3 of "send 0.001 to
// alice" are "sen", so the model gets "{{slot.token}}d {{slot.amount}} to alice". The "eth" message is gone, and
// "alice", no longer a slot (the precheck dropped it), is sent as plain text to NEAR AI.
// On main, chat runs on v2 (223c6ae2) and v1 turn.ts was removed (88169f16). There each slot's range is checked
// against the text before masking (intentV2.ts placeSlotSpan), and names are masked by the gate itself (a27454c5).
//
// How it works: offline, no network, no key. Local ONNX models from the checkout are used. The conversation runs in
// one session on the chat pipeline the checkout has:
//   v1 (0f0de0c):   createPipelineAgent -> turn.ts, the harness `pnpm harness` ran (the desktop worker at this commit
//                   did not host the harness yet); no contacts, as in `pnpm harness`.
//   v2 (main):      createAppAgentV2 -> turnV2.ts, the app's chat path; no contacts.
// Only external I/O is faked: the LLM is a stub that RECORDS every message it is sent (system prompts are summarised,
// everything else is printed in full) and, like a well-behaved model, proposes the transfer with the slot refs it is
// given; the Sepolia node is the checkout's own tests/unit/harness/prechecksFixtures.ts mockNode; draft preparation
// records the request. Nothing in the pipeline is bypassed: what the stub receives is what NEAR AI would receive.
//
// Checks on everything sent to the model: GARBLED = a slot ref glued to letters ("{{slot.token}}d"), i.e. a placeholder
// landed inside a word; NAME LEAK = "alice" in plain text. Control: a one-message send to an address, which must reach
// the model and be neither garbled nor leak anything.
//
// Both commits at once: pnpm exec tsx <this file> [args]   (no --paws; from any PAWS checkout's backend/; ../_both.mts)
// Usage (from the PAWS checkout's backend/ folder):
//   pnpm exec tsx <this file> [--paws <PAWS checkout>]
// Exit: 1 = VULNERABLE (garbled request or "alice" sent unmasked), 0 = not reproduced,
//       2 = could not run (no known pipeline, or the conversation / control never reached the model).
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runBoth } from "../_both.mts";
// No --paws: run at the buggy commit AND current main in one go, and print one verdict (see ../_both.mts).
if (!process.argv.includes("--paws")) runBoth(import.meta.url, "backend");

const argv = process.argv.slice(2);
const ai = argv.indexOf("--paws");
const PAWS = resolve(ai >= 0 && argv[ai + 1] ? argv[ai + 1]! : resolve(process.cwd(), ".."));
const B = PAWS + "/backend/";
const out = (s: string) => process.stdout.write(s + "\n");
const has = (f: string, needle: string) => existsSync(B + f) && readFileSync(B + f, "utf8").includes(needle);
const V2 = has("src/pipeline/harness/app.ts", "export function createAppAgentV2");
const V1 = !V2 && has("src/pipeline/harness/agent.ts", "export function createPipelineAgent") && existsSync(B + "src/pipeline/harness/turn.ts");
if (!V1 && !V2) {
  out(`no known chat pipeline (harness/app.ts createAppAgentV2 or harness/agent.ts + turn.ts) in ${PAWS} (pass --paws <dir>)`);
  process.exit(2);
}
const { nodeAssetSource } = await import(B + "src/pipeline/intent/index.ts");
const { createMockPlatform } = await import(B + "src/platform/mock.ts");
const { mockNode } = await import(B + "tests/unit/harness/prechecksFixtures.ts");
const { DEFAULT_CONFIG } = await import(B + "src/security/switches.ts");
const assets = nodeAssetSource();

const SEPOLIA = "eip155:11155111";
const FROM = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
const ADDR = "0x52908400098527886E0F7030069857D2E4169EE7";
const NAME = /\balice\b/i;
const GLUED = /\{\{slot\.\w+\}\}[A-Za-z]|[A-Za-z]\{\{slot\.\w+\}\}/;
const RUNS = [
  { name: "the finding: token asked by a question, then the address", turns: ["send 0.001 to alice", "eth", ADDR], control: false },
  { name: "control: one message, address given", turns: [`send 0.001 eth to ${ADDR}`], control: true },
];

type Msg = { role: string; content: string };
/** The stub LLM: records every request; proposes a transfer with the recipient ref the request offers, else answers. */
function stubLlm() {
  const requests: { messages: Msg[] }[] = [];
  const transport = {
    async complete(req: { messages: Msg[] }) {
      requests.push(req);
      const sys = req.messages.find((m) => m.role === "system")?.content ?? "";
      const user = req.messages.filter((m) => m.role !== "system").map((m) => m.content).join("\n");
      const to = ["{{slot.recipient}}", "{{slot.recipient_name}}"].find((r) => user.includes(r));
      let content: string;
      if (sys.includes("PAWS_INTENT_PLANNER")) content = JSON.stringify({ type: "plan", tasks: [] });
      else if (user.includes('"intent":"send_crypto"') && to) content = JSON.stringify({ type: "proposal", action: "transfer", args: { to, amount: "{{slot.amount}}", token: "{{slot.token}}" } });
      else content = JSON.stringify({ type: "final", text: "Okay." });
      return { ok: true, content, model: "stub", latencyMs: 1 };
    },
  };
  return { transport, requests };
}

/**
 * One agent of the checkout's chat pipeline, with the stub LLM and a recording draft preparer. Built once (the models
 * load once); each run uses its own session.
 */
async function newAgent() {
  const llm = stubLlm();
  const prepared: { to: string }[] = [];
  const wallets = [{ id: "w1", name: "w1", createdAt: "", accounts: [{ chainId: SEPOLIA, address: FROM, derivationPath: "m/44'/60'/0'/0/0" }] }];
  const drafts = {
    prepareSend: async (req: { from: string; to: string; amount: string }) => {
      prepared.push(req);
      return { id: "d1", chainId: SEPOLIA, from: req.from, to: req.to, amount: req.amount, amountWei: "1000000000000000", expiresAt: 9e12, estimatedFee: "0.00002", maxTotal: "0.00102" };
    },
  };
  const ctx = { wallet: "w1", from: FROM };
  let send: (text: string, sessionId: string) => Promise<any>;
  if (V2) {
    const { createAppAgentV2 } = await import(B + "src/pipeline/harness/app.ts");
    const platform = createMockPlatform({ wallets, rpc: mockNode({ eth: 10n ** 18n }), contactRows: [], security: { config: async () => DEFAULT_CONFIG }, drafts });
    const a = createAppAgentV2({ platform, assets, extractor: { analyze: async () => [] }, transport: llm.transport });
    send = async (text, sessionId) => (await a.handleMessage({ sessionId, text, ctx })).response;
  } else {
    const { createPipelineAgent } = await import(B + "src/pipeline/harness/agent.ts");
    const { MemoryContacts } = await import(B + "src/contacts/types.ts");
    const platform = createMockPlatform({ wallets, rpc: mockNode({ eth: 10n ** 18n }), drafts });
    const a = createPipelineAgent({ platform, assets, contacts: new MemoryContacts([]), transport: llm.transport, timezone: "UTC", sleep: async () => {} });
    send = (text, sessionId) => a.handleMessage({ sessionId, text, ctx });
  }
  return { send, prepared, llm };
}

const indent = (t: string) => t.replace(/\n/g, "\n      ");

out(`PAWS checkout: ${PAWS}`);
out(
  V2
    ? "pipeline: v2, createAppAgentV2 -> turnV2.ts (the app's chat path; v1 turn.ts is gone on this commit)"
    : "pipeline: v1, createPipelineAgent -> turn.ts (the harness `pnpm harness` ran; the desktop worker did not host it yet)",
);
out("contacts: none (alice is not saved)\n");

let vulnerable = false;
let couldNotRun = "";
const t = await newAgent();
for (const [n, run] of RUNS.entries()) {
  out(`=== ${run.name}`);
  const firstCall = t.llm.requests.length;
  for (const text of run.turns) {
    const calls = t.llm.requests.length;
    const r = await t.send(text, `s${n + 1}`);
    out(`--- user: ${JSON.stringify(text)}`);
    out(`  app:  ${r.kind} (${r.audit?.rule ?? "?"}): ${JSON.stringify(r.text)}`);
    const sent = t.llm.requests.slice(calls);
    out(`  sent to the model: ${sent.length ? `${sent.length} call(s)` : "nothing"}`);
    for (const [k, q] of sent.entries())
      for (const m of q.messages) {
        if (m.role === "system") out(`    call ${k + 1} [system] (${m.content.length} chars; "alice" in it: ${NAME.test(m.content) ? "YES" : "no"})`);
        else out(`    call ${k + 1} [${m.role}]\n      ${indent(m.content)}`);
      }
  }
  const all = t.llm.requests.slice(firstCall).flatMap((q) => q.messages);
  const garbled = all.filter((m) => GLUED.test(m.content)).map((m) => GLUED.exec(m.content)![0]);
  const leaked = all.some((m) => NAME.test(m.content));
  out(`  checks: reached the model: ${all.length ? "yes" : "NO"}; garbled slot refs: ${garbled.length ? `YES (${[...new Set(garbled)].join(", ")})` : "none"}; "alice" in plain text: ${leaked ? "YES" : "no"}`);
  if (!all.length) couldNotRun ||= `${run.name}: never reached the model`;
  if (run.control) {
    out(`  -> ${garbled.length || leaked ? "control NOT clean" : "ok (control)"}`);
    if (garbled.length || leaked) couldNotRun ||= "the control is not clean, so the checks are not what this script expects";
  } else {
    const bad = garbled.length > 0 || leaked;
    out(`  -> ${bad ? `VULNERABLE: ${[garbled.length ? "garbled request" : "", leaked ? "name sent unmasked" : ""].filter(Boolean).join(" + ")}` : "ok: clean request"}`);
    if (bad) vulnerable = true;
  }
  out("");
}
if (couldNotRun) {
  out(`RESULT: could not run: ${couldNotRun}`);
  process.exit(2);
}
out(`RESULT: ${vulnerable ? "VULNERABLE: after the precheck question the model gets a garbled request with the name unmasked" : "NOT REPRODUCED"}`);
process.exit(vulnerable ? 1 : 0);
