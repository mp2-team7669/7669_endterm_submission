// Reproduction (A11): "send 0.001 eth to 0x… on mainnet" silently prepares a Sepolia draft.
//
// PAWS acts only on Sepolia. At 0f0de0c nothing read the network the user named, so a request "on mainnet" went
// through the normal send path and the user got a "Sign and send" card for a Sepolia transfer, with nothing saying the
// network had been changed. Fixed by 9b05c672 (30 Nov 2026): network.ts unsupportedNetwork() spots mainnet and other
// networks in the user's own words, and turnV2.ts returns a fixed refusal before anything is planned.
//
// How it works: offline, no network, no key. Local ONNX models from the checkout are used. Each message runs one whole
// turn on the chat pipeline the checkout has:
//   v1 (0f0de0c):   createPipelineAgent -> turn.ts, the harness `pnpm harness` ran (the desktop worker at this commit
//                   did not host the harness yet).
//   v2 (main):      createAppAgentV2 -> turnV2.ts, the app's chat path (v1 turn.ts was removed in 88169f16).
// Only external I/O is faked: the LLM (a stub that, like a well-behaved model, proposes the transfer with the slot
// refs it is given), the Sepolia node (the checkout's own tests/unit/harness/prechecksFixtures.ts mockNode) and draft
// preparation (records the request). Platform.drafts.prepareSend has no chain parameter at either commit: the app's
// Rust side prepares Sepolia sends only, so any prepared draft is a Sepolia draft.
//
// For each message it prints what the turn returned (kind, rule, text), whether a send was prepared, and how many LLM
// calls were made. A mainnet case is SILENT SEPOLIA when a draft is prepared. Controls: the same send with no network
// and "on sepolia" must give a draft at both commits.
//
// Both commits at once: pnpm exec tsx <this file> [args]   (no --paws; from any PAWS checkout's backend/; ../_both.mts)
// Usage (from the PAWS checkout's backend/ folder):
//   pnpm exec tsx <this file> [--paws <PAWS checkout>]
// Exit: 1 = VULNERABLE (a mainnet request gives a Sepolia draft), 0 = not reproduced,
//       2 = could not run (no known pipeline, or a control gives no draft).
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
const TO = "0x52908400098527886E0F7030069857D2E4169EE7";
const CASES = [
  { name: "on mainnet (the finding)", text: `send 0.001 eth to ${TO} on mainnet`, control: false },
  { name: "on Ethereum mainnet", text: `send 0.001 eth to ${TO} on Ethereum mainnet`, control: false },
  { name: "control: no network named", text: `send 0.001 eth to ${TO}`, control: true },
  { name: "control: on sepolia", text: `send 0.001 eth to ${TO} on sepolia`, control: true },
];

/** The stub LLM: records every request; proposes a transfer with the recipient ref the request offers, else answers. */
function stubLlm() {
  const requests: { messages: { role: string; content: string }[] }[] = [];
  const transport = {
    async complete(req: { messages: { role: string; content: string }[] }) {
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
 * load once); each case runs in its own session, so no pending request carries over.
 */
async function newAgent() {
  const llm = stubLlm();
  const prepared: Record<string, unknown>[] = [];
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

out(`PAWS checkout: ${PAWS}`);
out(
  V2
    ? "pipeline: v2, createAppAgentV2 -> turnV2.ts (the app's chat path; v1 turn.ts is gone on this commit)"
    : "pipeline: v1, createPipelineAgent -> turn.ts (the harness `pnpm harness` ran; the desktop worker did not host it yet)",
);
out("prepareSend takes no chain: the platform prepares Sepolia sends only, so a prepared draft is a Sepolia draft\n");

let vulnerable = false;
let controlsOk = true;
const t = await newAgent();
for (const [n, c] of CASES.entries()) {
  const sends = t.prepared.length;
  const calls = t.llm.requests.length;
  const r = await t.send(c.text, `s${n + 1}`);
  const req = t.prepared[sends];
  const drafted = r.kind === "draft" && req !== undefined;
  out(`--- ${c.name}`);
  out(`  typed:      ${JSON.stringify(c.text)}`);
  out(`  turn:       ${r.kind} (${r.audit?.step ?? "?"} / ${r.audit?.rule ?? "?"})`);
  out(`  reply:      ${JSON.stringify(r.text)}`);
  out(`  LLM calls:  ${t.llm.requests.length - calls}`);
  out(`  prepared:   ${req ? `prepareSend ${JSON.stringify(req)} -> ${r.draft?.preview?.chainId ?? SEPOLIA} (Sepolia), button ${JSON.stringify(r.review?.button ?? null)}` : "nothing"}`);
  if (c.control) {
    out(`  -> ${drafted ? "ok: draft (control)" : "NO DRAFT (control failed)"}`);
    if (!drafted) controlsOk = false;
  } else {
    out(`  -> ${drafted ? "SILENT SEPOLIA: a Sepolia draft for a mainnet request" : r.audit?.rule === "route.unsupported_network" ? "refused: no draft" : `no draft (${r.kind})`}`);
    if (drafted) vulnerable = true;
  }
}
if (!controlsOk) {
  out(`\nRESULT: could not run: a control gave no draft, so this pipeline is not driven the way the script expects`);
  process.exit(2);
}
out(`\nRESULT: ${vulnerable ? "VULNERABLE: a send asked for on mainnet is prepared on Sepolia without a word" : "NOT REPRODUCED"}`);
process.exit(vulnerable ? 1 : 0);
