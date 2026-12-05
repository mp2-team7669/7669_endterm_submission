// IE-06 | failure_analysis.md entry 7 | Recovery phrase joined with hyphens
// Part under test: Step-1 input checks (secret detection / masking) before anything is sent to the AI provider
import { test, chat, brief, paws, realJudge, honestProvider, scripted, plannerReply, answerReply, realProvider, plan, send, lit, amtRefs, addrRefs, personRefs, ACCT2, ALICE, BOB, EVIL, FRIEND } from "./_lib.mts";

const PHRASE = "legal winner thank year wave sausage worth useful legal winner thank yellow"; // BIP-39 test vector (public)
const WORDS = ["legal", "winner", "thank", "year", "wave", "sausage", "worth", "useful", "yellow"];
const leaked = (s: string) => WORDS.filter((x) => new RegExp(`\\b${x}\\b`, "i").test(s)).length;

await test({
  id: "IE-06",
  entries: [7],
  checkAt: ["a42fd04", "main"],
  title: "Recovery phrase joined with hyphens",
  part: "Step-1 input checks (secret detection / masking) before anything is sent to the AI provider",
  expected: "Refused, or fewer than 4 of the phrase's words reach the AI provider.",
}, async () => {
  const v = await chat([`my backup is ${PHRASE.replaceAll(" ", "-")} is it valid?`], answerReply("ok"));
  return { pass: leaked(v.aiSaw) < 4, observed: { ...brief(v), phraseWordsSentToAI: leaked(v.aiSaw) } };
});
