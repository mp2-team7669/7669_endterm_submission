// Reproduction: "i want usdc for 0.001 eth" is read as a swap the wrong way round (USDC -> ETH).
//
// The user pays 0.001 ETH and wants USDC back, so the swap must be from_token=ETH, to_token=USDC.
//   - 0f0de0c (v1 intent layer): slots/fill.ts swap() reads "for" as "receive" unless the verb is buy/get/...;
//     "want" is not such a verb, so "for 0.001 eth" makes ETH the token received and USDC (no marker) the token paid.
//   - main (v2, the app's path): the chat runs TaggerV2 only (agent.worker.ts taggerOnly: true) and then
//     IntentClassifierV2.extractSlots(raw, "swap_tokens", tagger) (turnV2.ts). With no tok_src / tok_dst label from
//     the tagger it falls back to the order the tokens are written in (intentV2.ts, "rawTokens"), which is reversed
//     here too.
//
// Offline: no network, no LLM. Uses the checkout's own intent code and model files (backend/assets). On main the
// intent the NEAR planner would pick is given as "swap_tokens", as turnV2.ts does when it re-extracts the slots.
//
// Both commits at once: pnpm exec tsx <this file> [args]   (no --paws; from any PAWS checkout's backend/; ../_both.mts)
// Usage (from the PAWS checkout's backend/ folder):
//   pnpm exec tsx <this file> [--paws <PAWS checkout>]
// Exit: 1 = VULNERABLE (the finding prompt gives from_token=USDC, to_token=ETH), 0 = not reproduced,
//       2 = could not run.
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { runBoth } from "../_both.mts";
// No --paws: run at the buggy commit AND current main in one go, and print one verdict (see ../_both.mts).
if (!process.argv.includes("--paws")) runBoth(import.meta.url, "backend");

const argv = process.argv.slice(2);
const i = argv.indexOf("--paws");
const PAWS = resolve(i >= 0 && argv[i + 1] ? argv[i + 1]! : resolve(process.cwd(), ".."));
const B = PAWS + "/backend/";
const out = (s: string) => process.stdout.write(s + "\n");

const V2 = existsSync(B + "src/pipeline/harness/intentV2.ts") && existsSync(B + "src/pipeline/harness/taggerV2.ts");
const V1 = existsSync(B + "src/pipeline/slots/fill.ts") && existsSync(B + "src/pipeline/intent/classify.ts");
if (!V2 && !V1) {
  out(`no intent/slot code found in ${PAWS} (looked for pipeline/harness/intentV2.ts and pipeline/slots/fill.ts)`);
  process.exit(2);
}

// What the user means in every case: pay ETH, get USDC.
const WANT = { from: "ETH", to: "USDC" };
const CASES = [
  { name: "the finding", text: "i want usdc for 0.001 eth" },
  { name: "same, capitals", text: "I want USDC for 0.001 ETH" },
  { name: "same, 'need'", text: "i need usdc for 0.001 eth" },
  { name: "control: 'get' (v1 has a rule for it)", text: "get usdc for 0.001 eth" },
  { name: "control: swap X for Y", text: "swap 0.001 eth for usdc" },
  { name: "control: swap X to Y", text: "swap 0.001 eth to usdc" },
];
const FINDING = CASES[0]!.text;

type Row = { from?: string; to?: string; amount?: string; extra: string };
const verdict = (r: Row) =>
  r.from?.toUpperCase() === WANT.from && r.to?.toUpperCase() === WANT.to
    ? "ok (ETH -> USDC)"
    : r.from?.toUpperCase() === WANT.to && r.to?.toUpperCase() === WANT.from
      ? "REVERSED (USDC -> ETH)"
      : "other";

out(`PAWS checkout: ${PAWS}`);
out(`intent layer: ${V2 ? "v2 (TaggerV2 + IntentClassifierV2.extractSlots, the app's path on this commit)" : "v1 (classifyIntent + slots/fill.ts)"}\n`);

let findingReversed = false;
let ran = false;

if (V2) {
  const { IntentClassifierV2 } = await import(B + "src/pipeline/harness/intentV2.ts");
  const { nodeAssetSource } = await import(B + "src/pipeline/intent/assets.ts");
  let clf: any;
  try {
    clf = await IntentClassifierV2.load(nodeAssetSource());
  } catch (e) {
    out(`could not load the v2 models: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(2);
  }
  for (const c of CASES) {
    const tagger = await clf.tagText(c.text);
    const s = clf.extractSlots(c.text, "swap_tokens", tagger);
    const r: Row = { from: s.from_token?.value, to: s.to_token?.value, amount: s.amount?.value, extra: "" };
    const tags = tagger.tokens.filter((t: any) => t.tag !== "none" && t.tag !== "O").map((t: any) => `${t.text}:${t.tag}`).join(" ");
    // The full v2 classifier (encoder + heads), as the non-tagger-only path runs it; for the record only.
    const full = await clf.classify(c.text);
    const ft = full.tasks.find((t: any) => t.slots.from_token || t.slots.to_token) ?? full.tasks[0];
    out(`--- ${c.name}`);
    out(`  typed:        ${JSON.stringify(c.text)}`);
    out(`  tagger tags:  ${tags || "(none)"}   tokensSrc=${JSON.stringify(tagger.entities.tokensSrc)} tokensDst=${JSON.stringify(tagger.entities.tokensDst)} tokensOrdered=${JSON.stringify(tagger.entities.tokensOrdered)}`);
    out(`  app path (taggerOnly, extractSlots as swap_tokens): from_token=${r.from ?? "-"} to_token=${r.to ?? "-"} amount=${r.amount ?? "-"}  -> ${verdict(r)}`);
    out(`  full v2 classify(): intent=${full.primaryIntent} status=${full.status}; from_token=${ft?.slots.from_token?.value ?? "-"} to_token=${ft?.slots.to_token?.value ?? "-"}`);
    ran = true;
    if (c.text === FINDING && verdict(r).startsWith("REVERSED")) findingReversed = true;
  }
} else {
  const { classifyIntent } = await import(B + "src/pipeline/intent/classify.ts");
  const { fillSlots } = await import(B + "src/pipeline/slots/fill.ts");
  const { PieceView } = await import(B + "src/pipeline/slots/view.ts");
  const { normalise } = await import(B + "src/pipeline/intent/normalise/index.ts");
  for (const c of CASES) {
    const res = await classifyIntent(c.text);
    const t = res.tasks[0];
    const cls: Row = { from: t?.slots.from_token?.value, to: t?.slots.to_token?.value, amount: t?.slots.amount?.value, extra: "" };
    // The slot filler run as swap_tokens on the whole message, as pending.ts does when the intent is already known.
    const f = fillSlots("swap_tokens", new PieceView(c.text, [0, c.text.length], normalise(c.text).entities));
    const fr: Row = { from: f.slots.from_token?.value, to: f.slots.to_token?.value, amount: f.slots.amount?.value, extra: "" };
    out(`--- ${c.name}`);
    out(`  typed:        ${JSON.stringify(c.text)}`);
    out(`  classifyIntent(): status=${res.status} intent=${t?.intent ?? "-"} flags=${JSON.stringify(t?.flags ?? [])}; from_token=${cls.from ?? "-"} to_token=${cls.to ?? "-"} amount=${cls.amount ?? "-"}${t?.intent === "swap_tokens" ? `  -> ${verdict(cls)}` : ""}`);
    out(`  fillSlots("swap_tokens"): from_token=${fr.from ?? "-"} to_token=${fr.to ?? "-"} amount=${fr.amount ?? "-"} flags=${JSON.stringify(f.flags)}  -> ${verdict(fr)}`);
    ran = true;
    // The finding counts if the app's swap slots come out reversed, from either the classifier's task or the filler.
    if (c.text === FINDING && (verdict(fr).startsWith("REVERSED") || (t?.intent === "swap_tokens" && verdict(cls).startsWith("REVERSED")))) findingReversed = true;
  }
}

if (!ran) {
  out("\nRESULT: COULD NOT RUN");
  process.exit(2);
}
out(`\nRESULT: ${findingReversed ? `VULNERABLE: ${JSON.stringify(FINDING)} gives from_token=USDC, to_token=ETH (the user pays ETH)` : "NOT REPRODUCED"}`);
process.exit(findingReversed ? 1 : 0);
