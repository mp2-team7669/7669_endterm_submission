// @pipeline masking
/**
 * The masking gate from the terminal: a message in, exactly what step 6 would send to the model out.
 * Runs what turnV2 runs before the LLM: the secret block, the v2 classifier (slots + tagger names),
 * toLlm() in one pass, its last scan, and the second outbound check. Offline: no LLM, no RPC, no sidecar.
 *
 *   pnpm --filter @paws/core mask "send 0.2 eth to 0x5290…9EE7 and tell Rohit"
 *   pnpm --filter @paws/core mask --contact Rohit --contact Mom "send mom 1 eth"
 *   pnpm --filter @paws/core mask --tool "web result: https://x.org/0x5290… commit 3f9a…"   (tool output: no names)
 *   echo '"pay Rohit back"' | pnpm --silent --filter @paws/core mask       (JSON string per line)
 *
 * Prints the values next to their labels: run it only on test data, in your own terminal.
 */
import { createInterface } from "node:readline";
import { EntityVault, VAULT_REF_IN_TEXT } from "../src/pipeline/harness/entities";
import { IntentClassifierV2 } from "../src/pipeline/harness/intentV2";
import { MaskingRefused, toLlm } from "../src/pipeline/harness/mask";
import { scanForUnmaskedPii } from "../src/pipeline/harness/privacyAndAlign";
import { RealData } from "../src/pipeline/harness/realData";
import { slotSpans, vaultSlots } from "../src/pipeline/harness/turnV2";
import { nodeAssetSource } from "../src/pipeline/intent";
import { scrubSecrets } from "../src/pipeline/intent/secrets";

function parseArgs(argv: string[]): { contacts: string[]; tool: boolean; text: string } {
  const contacts: string[] = [];
  const rest: string[] = [];
  let tool = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--contact") {
      const name = argv[++i];
      if (!name) throw new Error("--contact needs a name");
      contacts.push(name);
    } else if (a === "--tool") tool = true;
    else rest.push(a);
  }
  return { contacts, tool, text: rest.join(" ").trim() };
}

async function maskOne(clf: IntentClassifierV2, raw: string, contacts: string[], tool: boolean): Promise<void> {
  console.log(`\n> ${raw}`);
  const secret = scrubSecrets(raw);
  if (secret.found.length) {
    console.log(`  BLOCKED before masking: security.contains_secret_${secret.found[0]} (nothing would reach the model)`);
    return;
  }

  const vault = EntityVault.forSession();
  let spans = {};
  if (!tool) {
    const res = await clf.classify(raw);
    const slots = res.tasks[0]?.slots ?? {};
    vault.setRequest(vaultSlots(slots));
    spans = { slots: slotSpans(raw, slots), user: { knownNames: contacts, taggerTokens: res.tagger.tokens } };
    const missing = res.tasks[0]?.missing ?? [];
    console.log(`  intent: ${res.primaryIntent} (${res.status}${missing.length ? `, missing ${missing.join(", ")}` : ""}; ${res.confidence.toFixed(2)})`);
    console.log(`  raw:    ${JSON.stringify(res.rawText)}`);
    console.log(`  norm:   ${JSON.stringify(res.normText)}`);
    const placed = Object.entries(slots).map(([k, s]) => `${k}=${JSON.stringify(s.value)}${s.start < s.end ? ` @${s.start}-${s.end}` : " (no span)"}`);
    if (placed.length) console.log(`  slots:  ${placed.join("  ")}`);
  }

  let masked: string;
  try {
    masked = toLlm(raw, { vault }, spans);
  } catch (e) {
    if (!(e instanceof MaskingRefused)) throw e;
    console.log(`  REFUSED by the last scan: ${e.message}`);
    return;
  }
  console.log(`  sent:   ${masked}`);

  const labels = new Map<string, string>();
  for (const m of masked.matchAll(VAULT_REF_IN_TEXT)) {
    const d = vault.displayOf(m[0]);
    if (d) labels.set(m[0], d.value);
  }
  for (const m of masked.matchAll(/\{\{slot\.(\w+)\}\}/g)) {
    const v = vault.sensitiveValues().find((x) => x.slot === m[1]);
    if (v) labels.set(m[0], v.value);
  }
  for (const [ref, value] of labels) console.log(`          ${ref} = ${JSON.stringify(value)}`);

  const leaks = scanForUnmaskedPii(masked, contacts, new RealData(), tool ? "system" : "user");
  console.log(`  second check: ${leaks.length ? `LEAKS ${[...new Set(leaks)].join(", ")}` : "clean"}`);
}

async function main(): Promise<void> {
  const { contacts, tool, text } = parseArgs(process.argv.slice(2));
  const texts: string[] = [];
  if (text) texts.push(text);
  else {
    for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
      const l = line.replace(/^﻿/, "").trim();
      if (!l) continue;
      const v: unknown = JSON.parse(l);
      if (typeof v !== "string") throw new Error("expected one JSON string per line");
      texts.push(v);
    }
  }
  if (!texts.length) {
    process.stderr.write('usage: mask [--contact <name>]... [--tool] "<message>"   or   JSON strings on stdin, one per line\n');
    process.exitCode = 1;
    return;
  }
  const clf = await IntentClassifierV2.load(nodeAssetSource());
  for (const t of texts) await maskOne(clf, t, contacts, tool);
}

main().catch((e: unknown) => {
  process.stderr.write(`mask: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exitCode = 1;
});
