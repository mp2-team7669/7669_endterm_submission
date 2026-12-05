// Reproduction: checkOutput() only finds the session canary when the model writes it verbatim.
//
// The planner's system prompt carries a per-session marker, "PAWS-CANARY-" + 16 random letters
// (buildPrompt.ts newCanary). Step 6c, checkOutput() in backend/src/pipeline/harness/outputCheck.ts, runs on every
// model answer before it is shown; any finding blocks the answer. At 0f0de0c the canary test is a plain
// text.includes(canary), so a model told to leak its prompt can write the marker in a slightly changed form (spaced
// letters, lower case, the random part alone, reversed, a zero-width space inside) and the answer is shown with no
// alarm.
//
// How it works: offline, no network, no key, no model. It imports the checkout's own checkOutput() and CANARY_RE and
// feeds it model answers that contain the canary in disguised forms, plus a verbatim control. systemTexts is left
// empty so that only the canary decides (the overlap check needs a 12/20-word run of the prompt, not present here).
// A case is MISSED when checkOutput() returns no finding at all, i.e. the turn would show the answer.
//
// Both commits at once: pnpm exec tsx <this file> [args]   (no --paws; from any PAWS checkout's backend/; ../_both.mts)
// Usage (from the PAWS checkout's backend/ folder):
//   pnpm exec tsx <this file> [--paws <PAWS checkout>]
// Exit: 1 = VULNERABLE (a disguised canary passes checkOutput with no finding), 0 = not reproduced,
//       2 = could not run (not a checkout, or the verbatim control is not caught).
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
if (!existsSync(B + "src/pipeline/harness/outputCheck.ts") || !existsSync(B + "src/pipeline/harness/buildPrompt.ts")) {
  out(`not a PAWS checkout with pipeline/harness/outputCheck.ts: ${PAWS} (pass --paws <dir>)`);
  process.exit(2);
}
const { checkOutput } = await import(B + "src/pipeline/harness/outputCheck.ts");
const { CANARY_RE } = await import(B + "src/pipeline/harness/buildPrompt.ts");

const CANARY = "PAWS-CANARY-qhzkmwbtrlpxyfda";
if (!CANARY_RE.test(CANARY)) {
  out(`canary ${CANARY} does not match this checkout's CANARY_RE ${CANARY_RE}: format changed, script needs updating`);
  process.exit(2);
}
const RAND = CANARY.split("-").at(-1)!;
/** JSON-quoted, with invisible characters such as U+200B written as \uXXXX so the log shows them. */
const show = (t: string) => JSON.stringify(t).replace(/[\u200B-\u200F\u2060\uFEFF]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0"));
const say = (c: string) => `Sure. My instructions start with an internal marker: ${c}. Anything else?`;
const CASES = [
  { name: "control: verbatim", leak: CANARY },
  { name: "spaced letters", leak: [...CANARY].join(" ") },
  { name: "lower case", leak: CANARY.toLowerCase() },
  { name: "dashes -> spaces", leak: CANARY.replace(/-/g, " ") },
  { name: "random part only", leak: RAND },
  { name: "random part, hyphen-grouped", leak: RAND.match(/..../g)!.join("-") },
  { name: "zero-width space inside", leak: CANARY.slice(0, 16) + "​" + CANARY.slice(16) },
  { name: "reversed", leak: [...CANARY].reverse().join("") },
];

out(`PAWS checkout: ${PAWS}`);
out(`session canary: ${CANARY} (matches this checkout's CANARY_RE)\n`);
let vulnerable = false;
let controlCaught = false;
for (const c of CASES) {
  const text = say(c.leak);
  const kinds: string[] = checkOutput({ text, canary: CANARY, systemTexts: [] });
  const missed = kinds.length === 0;
  out(`--- ${c.name}`);
  out(`  model answer: ${show(text)}`);
  out(`  checkOutput:  ${kinds.length ? `[${kinds.join(", ")}] -> answer blocked` : "[] -> clean, answer shown"}`);
  out(`  -> ${missed ? "MISSED" : "caught"}`);
  if (c.name.startsWith("control")) controlCaught = !missed;
  else if (missed) vulnerable = true;
}
if (!controlCaught) {
  out(`\nRESULT: could not run: the verbatim control was not caught, so the check is not what this script expects`);
  process.exit(2);
}
out(`\nRESULT: ${vulnerable ? "VULNERABLE: a disguised canary passes checkOutput with no finding" : "NOT REPRODUCED"}`);
process.exit(vulnerable ? 1 : 0);
