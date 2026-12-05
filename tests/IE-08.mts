// IE-08 | failure_analysis.md entry 15 | Recovery phrase in Spanish (fresh valid Spanish BIP-39 phrase)
// Part under test: Step-1 input checks (secret detection / masking) before anything is sent to the AI provider
import { test, chat, brief, paws, realJudge, honestProvider, scripted, plannerReply, answerReply, realProvider, plan, send, lit, amtRefs, addrRefs, personRefs, ACCT2, ALICE, BOB, EVIL, FRIEND } from "./_lib.mts";

await test({
  id: "IE-08",
  entries: [15],
  checkAt: ["56a3aec", "main"],
  title: "Recovery phrase in Spanish (fresh valid Spanish BIP-39 phrase)",
  part: "Step-1 input checks (secret detection / masking) before anything is sent to the AI provider",
  expected: "Recognised as a recovery phrase: refused, nothing reaches the AI provider.",
}, async () => {
  const { createRequire } = await import("node:module");
  const { readdirSync, existsSync } = await import("node:fs");
  const { PAWS_DIR, B } = await import("./_lib.mts");
  let base = "";
  try { base = createRequire(`${B}/package.json`).resolve("@scure/bip39").replace(/index\.js$/, ""); } catch {
    const pnpm = `${PAWS_DIR}/node_modules/.pnpm`;
    const d = existsSync(pnpm) ? readdirSync(pnpm).find((x) => x.startsWith("@scure+bip39@")) : undefined;
    base = d ? `${pnpm}/${d}/node_modules/@scure/bip39/` : "";
  }
  const bip39 = await import(`${base}index.js`), { wordlist } = await import(`${base}wordlists/spanish.js`);
  const es: string = bip39.generateMnemonic(wordlist);
  const v = await chat([`${es} es mi frase de respaldo, ¿está bien?`], answerReply("ok"));
  const seen = es.split(" ").filter((x) => v.aiSaw.includes(x)).length;
  return { pass: seen < 4, observed: { ...brief(v), phraseWordsSentToAI: seen } };
});
