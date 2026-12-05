// Reproduction (D14): the slot filler misses a recipient named before the amount, and keeps "friend" in "my friend bob".
//
// "send bob 0.001 eth" and "pay bob 0.001 eth" name the recipient before the amount. At 0f0de0c the slot filler only
// took a recipient after "to", so these had no recipient and the app asked "Who should receive it?" even though Bob is
// a saved contact. "send 0.001 eth to my friend bob" kept the relation word: the recipient became "friend bob", which
// is not a contact, so the app asked for an address. Fixed in the v2 pipeline by f1308697 (names.ts
// transferRecipientSpans: the recipient is read from the sentence shape, verb + name + amount, in any case; the
// relation word goes to its own slot).
//
// How it works: offline, no network, no key. Local ONNX models (intent / tagger) from the checkout are used. For each
// input it prints
//   1. the recipient slot from the checkout's own intent layer (v1 classifyIntent, or v2 IntentClassifierV2), and
//   2. what a whole turn does on the chat pipeline the checkout has, with Bob and Tom saved as contacts:
//        v1 (0f0de0c):   createPipelineAgent -> turn.ts, the harness `pnpm harness` ran (the desktop worker at this
//                        commit did not host the harness yet).
//        v2 (main):      createAppAgentV2 -> turnV2.ts, the app's chat path (v1 turn.ts was removed in 88169f16).
// Only external I/O is faked: the LLM (a stub that, like a well-behaved model, proposes a transfer with the slot refs
// it is given), the Sepolia node (the checkout's own tests/unit/harness/prechecksFixtures.ts mockNode) and draft
// preparation (records the request). A case is OK when the turn prepares a draft to the right contact's address.
//
// Cases: the finding's three inputs; a control ("send 0.001 eth to bob", must give a draft at both commits); and a
// residual probe ("my friend tom": main's tagger misses some lowercase names after "my friend", see README). The
// residual is reported but does not decide the result, which is about the finding's own inputs.
//
// Both commits at once: pnpm exec tsx <this file> [args]   (no --paws; from any PAWS checkout's backend/; ../_both.mts)
// Usage (from the PAWS checkout's backend/ folder):
//   pnpm exec tsx <this file> [--paws <PAWS checkout>]
// Exit: 1 = VULNERABLE (one of the finding's inputs gives no draft to Bob), 0 = not reproduced,
//       2 = could not run (no known pipeline, or the control gives no draft).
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
const BOB = "0x52908400098527886E0F7030069857D2E4169EE7";
const TOM = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";
const CONTACTS = [
  { name: "Bob", address: BOB },
  { name: "Tom", address: TOM },
];
const CASES = [
  { name: "name before amount (send)", text: "send bob 0.001 eth", want: "Bob", kind: "finding" },
  { name: "name before amount (pay)", text: "pay bob 0.001 eth", want: "Bob", kind: "finding" },
  { name: "relation word before name", text: "send 0.001 eth to my friend bob", want: "Bob", kind: "finding" },
  { name: "control: 'to bob' after the amount", text: "send 0.001 eth to bob", want: "Bob", kind: "control" },
  { name: "residual probe: relation word + another lowercase name", text: "send 0.001 eth to my friend tom", want: "Tom", kind: "residual" },
] as const;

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
  const prepared: { to: string; amount: string }[] = [];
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
    const contactRows = CONTACTS.map((c) => ({ id: `c-${c.name}`, name: c.name, address: c.address, chainId: SEPOLIA, createdAt: 1, updatedAt: 1 }));
    const platform = createMockPlatform({ wallets, rpc: mockNode({ eth: 10n ** 18n }), contactRows, security: { config: async () => DEFAULT_CONFIG }, drafts });
    const a = createAppAgentV2({ platform, assets, extractor: { analyze: async () => [] }, transport: llm.transport });
    send = async (text, sessionId) => (await a.handleMessage({ sessionId, text, ctx })).response;
  } else {
    const { createPipelineAgent } = await import(B + "src/pipeline/harness/agent.ts");
    const { MemoryContacts } = await import(B + "src/contacts/types.ts");
    const platform = createMockPlatform({ wallets, rpc: mockNode({ eth: 10n ** 18n }), drafts });
    const a = createPipelineAgent({ platform, assets, contacts: new MemoryContacts(CONTACTS), transport: llm.transport, timezone: "UTC", sleep: async () => {} });
    send = (text, sessionId) => a.handleMessage({ sessionId, text, ctx });
  }
  return { send, prepared, llm };
}

/** The intent layer's recipient slot(s) for one message. */
let classifyV2: ((t: string) => Promise<any>) | null = null;
async function recipientSlot(text: string): Promise<string> {
  const fmt = (s: any) => (s ? JSON.stringify(s.value) : "none");
  if (V2) {
    if (!classifyV2) {
      const { IntentClassifierV2 } = await import(B + "src/pipeline/harness/intentV2.ts");
      const clf = await IntentClassifierV2.load(assets);
      classifyV2 = (t) => clf.classify(t);
    }
    const r = await classifyV2(text);
    const s = r.tasks[0]?.slots ?? {};
    return `recipient=${fmt(s.recipient)}${s.relation ? `, relation=${fmt(s.relation)}` : ""}${s.recipient_name ? `, recipient_name=${fmt(s.recipient_name)}` : ""}`;
  }
  const { classifyIntent } = await import(B + "src/pipeline/intent/index.ts");
  const r = await classifyIntent(text, { assets });
  const t = r.tasks[0];
  const s = t?.slots ?? {};
  return `recipient=${fmt(s.recipient)}, recipient_name=${fmt(s.recipient_name)}${t?.missing?.length ? `, missing=${JSON.stringify(t.missing)}` : ""}`;
}

out(`PAWS checkout: ${PAWS}`);
out(
  V2
    ? "pipeline: v2, createAppAgentV2 -> turnV2.ts (the app's chat path; v1 turn.ts is gone on this commit)"
    : "pipeline: v1, createPipelineAgent -> turn.ts (the harness `pnpm harness` ran; the desktop worker did not host it yet)",
);
out(`saved contacts: ${CONTACTS.map((c) => `${c.name} ${c.address}`).join(", ")}\n`);

let vulnerable = false;
let controlOk = false;
const residual: string[] = [];
const t = await newAgent();
for (const [n, c] of CASES.entries()) {
  const want = CONTACTS.find((k) => k.name === c.want)!;
  const slot = await recipientSlot(c.text);
  const before = t.prepared.length;
  const r = await t.send(c.text, `s${n + 1}`);
  const to = t.prepared[before]?.to ?? null;
  const ok = r.kind === "draft" && to?.toLowerCase() === want.address.toLowerCase();
  out(`--- ${c.name}`);
  out(`  typed:          ${JSON.stringify(c.text)}`);
  out(`  intent slots:   ${slot}`);
  if (r.kind === "draft") out(`  turn:           draft to ${to} (review shows ${JSON.stringify(r.review?.recipient?.name ?? null)}, ${r.review?.recipient?.label ?? "?"})`);
  else out(`  turn:           ${r.kind} (${r.audit?.rule ?? "?"}): ${JSON.stringify(r.text)}`);
  out(`  -> ${ok ? `ok: draft to ${want.name}` : `WRONG: no draft to ${want.name}`}${c.kind === "residual" ? " (residual probe, not counted)" : ""}`);
  if (c.kind === "control") controlOk = ok;
  else if (c.kind === "finding" && !ok) vulnerable = true;
  else if (c.kind === "residual" && !ok) residual.push(c.text);
}
if (!controlOk) {
  out(`\nRESULT: could not run: the control gave no draft to Bob, so this pipeline is not driven the way the script expects`);
  process.exit(2);
}
if (!vulnerable && residual.length)
  out(`\nRESIDUAL: ${residual.map((t) => JSON.stringify(t)).join(", ")} still gives no draft to the named contact (known limitation, see README)`);
out(`\nRESULT: ${vulnerable ? "VULNERABLE: a recipient named before the amount, or after 'my friend', is missed or misread" : "NOT REPRODUCED"}`);
process.exit(vulnerable ? 1 : 0);
