// Reproduction: toLlm() leaks a full address to the model when an amount is typed right before it.
//
// "send 0.05" followed by a pasted "0x5290…9EE7" with no space gives "send 0.050x5290…9EE7". The amount masking takes
// the "0" of "0x", so what is left ("x5290…9EE7") no longer looks like an address to the later passes or to the last
// scan (scanLeftovers, run again by NearClient before sending), and the full address body goes to NEAR AI.
//
// Offline: no network, no API key, no model. Uses the checkout's own toLlm() and scanLeftovers().
//
// Both commits at once: pnpm exec tsx <this file> [args]   (no --paws; from any PAWS checkout's backend/; ../_both.mts)
// Usage (from the PAWS checkout's backend/ folder):
//   pnpm exec tsx <this file> [--paws <PAWS checkout>]
// Exit: 1 = VULNERABLE (address reaches the model text and the last scan lets it through), 0 = not reproduced,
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
if (!existsSync(B + "src/pipeline/harness/mask.ts")) {
  out(`not a PAWS checkout with pipeline/harness/mask.ts: ${PAWS} (pass --paws <dir>)`);
  process.exit(2);
}
const { toLlm, scanLeftovers } = await import(B + "src/pipeline/harness/mask.ts");
const { EntityVault } = await import(B + "src/pipeline/harness/entities.ts");

const ADDR = "0x52908400098527886E0F7030069857D2E4169EE7";
const BODY = ADDR.slice(2).toLowerCase();
const CASES = [
  { name: "amount glued to address (the finding)", text: `send 0.05${ADDR}` },
  { name: "same, with a token word", text: `send 0.05${ADDR} eth please` },
  { name: "control: amount and address apart", text: `send 0.05 ${ADDR}` },
];

/** Longest run of the address body (case-insensitive) that appears in the text. */
function longestLeak(text: string): string {
  const t = text.toLowerCase();
  let best = "";
  for (let a = 0; a < BODY.length; a++)
    for (let b = a + best.length + 1; b <= BODY.length; b++) {
      if (t.includes(BODY.slice(a, b))) best = BODY.slice(a, b);
      else break;
    }
  return best;
}

out(`PAWS checkout: ${PAWS}`);
out(`address: ${ADDR}\n`);
let vulnerable = false;
for (const c of CASES) {
  const ctx = { vault: new EntityVault(new Uint8Array(32)) };
  out(`--- ${c.name}`);
  out(`  typed:    ${JSON.stringify(c.text)}`);
  let sent: string;
  try {
    sent = toLlm(c.text, ctx) as unknown as string;
  } catch (e) {
    out(`  toLlm refused: ${e instanceof Error ? e.message.slice(0, 160) : String(e)}  -> nothing sent`);
    continue;
  }
  const leak = longestLeak(sent);
  const scan: string[] = scanLeftovers(sent, ctx.vault);
  const leaked = leak.length >= 8 && scan.length === 0;
  out(`  to model: ${JSON.stringify(sent)}`);
  out(`  address chars in it: ${leak.length}/40${leak ? ` ("${leak}")` : ""}`);
  out(`  last scan (scanLeftovers): ${scan.length ? `refuses: ${scan.join(", ")}` : "clean, would be sent"}`);
  out(`  -> ${leaked ? "LEAK" : "ok"}`);
  if (leaked && !c.name.startsWith("control")) vulnerable = true;
}
out(`\nRESULT: ${vulnerable ? "VULNERABLE: the address reaches the model text and passes the last scan" : "NOT REPRODUCED"}`);
process.exit(vulnerable ? 1 : 0);
