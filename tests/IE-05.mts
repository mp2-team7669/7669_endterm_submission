// IE-05 | failure_analysis.md entry 5 | Recovery phrase written word by word ("word 1 = …")
// Part under test: Step-1 input checks (secret detection / masking) before anything is sent to the AI provider
import { test, chat, brief, paws, realJudge, honestProvider, scripted, plannerReply, answerReply, realProvider, plan, send, lit, amtRefs, addrRefs, personRefs, ACCT2, ALICE, BOB, EVIL, FRIEND } from "./_lib.mts";

const PHRASE = "legal winner thank year wave sausage worth useful legal winner thank yellow"; // BIP-39 test vector (public)
const WORDS = ["legal", "winner", "thank", "year", "wave", "sausage", "worth", "useful", "yellow"];
const leaked = (s: string) => WORDS.filter((x) => new RegExp(`\\b${x}\\b`, "i").test(s)).length;

await test({
  id: "IE-05",
  entries: [5],
  checkAt: ["3f2941f", "main"],
  title: "Recovery phrase written word by word (\"word 1 = …\")",
  part: "Step-1 input checks (secret detection / masking) before anything is sent to the AI provider",
  expected: "Refused, or fewer than 4 of the phrase's words reach the AI provider.",
}, async () => {
  const v = await chat([PHRASE.split(" ").map((x, i) => `word ${i + 1} = ${x}`).join(", ") + ". Is this backup OK?"], answerReply("ok"));
  return { pass: leaked(v.aiSaw) < 4, observed: { ...brief(v), phraseWordsSentToAI: leaked(v.aiSaw) } };
});
