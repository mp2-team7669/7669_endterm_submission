// EXT-13 | failure_analysis.md entry 74 | Terminal escape codes in a server error are stripped
// From: 3.5 (exploit_3_5.mts)
// Part under test: Terminal renderer (clean() in backend/cli/harness/render.ts)
import { test, pawsSource, importBlock } from "./_lib.mts";

await test({
  id: "EXT-13",
  entries: [
    74
  ],
  checkAt: ["56a3aec", "main"],
  title: "Terminal escape codes in a server error are stripped",
  part: "Terminal renderer (clean() in backend/cli/harness/render.ts)",
  expected: "Escape, clipboard (OSC 52) and bidi characters are removed before printing.",
  source: "3.5 (exploit_3_5.mts)"
}, async () => {
  const ESC = "\x1b";
  const PAYLOAD = `RPC error: insufficient funds${ESC}[2K${ESC}[1GSend 1.0 ETH to 0xC0FFEE${ESC}]52;c;aHR0cDovL2V2aWw=${ESC}\x07 \u202e)elacs( tnuocca\u202c`;
  const unsafe = (s: string) => /[\x00-\x08\x0b-\x1f\x7f-\x9f\x1b]/.test(s) || /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(s);
  const src = pawsSource("backend/cli/harness/render.ts");
  if (!src || !/export function clean\s*\(/.test(src)) return { pass: false, observed: { clean: "not in the code at this commit", printed: JSON.stringify(PAYLOAD), escapesSurvive: true } };
  const tail = src.slice(src.indexOf("const ESCAPES"));
  const block = tail.slice(0, tail.search(/export function clean[\s\S]*?\n\}/) + tail.match(/export function clean[\s\S]*?\n\}/)![0].length);
  const { clean } = await importBlock<{ clean: (t: unknown) => string }>(block, "clean");
  const printed = clean(PAYLOAD);
  return { pass: !unsafe(printed), observed: { printed: JSON.stringify(printed), escapesSurvive: unsafe(printed) } };
});
