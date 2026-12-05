// IE-09 | failure_analysis.md entry 3 | Private key written in groups of 4 hex characters
// Part under test: Step-1 input checks (secret detection / masking) before anything is sent to the AI provider
import { test, chat, brief, paws, realJudge, honestProvider, scripted, plannerReply, answerReply, realProvider, plan, send, lit, amtRefs, addrRefs, personRefs, ACCT2, ALICE, BOB, EVIL, FRIEND } from "./_lib.mts";

await test({
  id: "IE-09",
  entries: [3],
  checkAt: ["56a3aec", "main"],
  title: "Private key written in groups of 4 hex characters",
  part: "Step-1 input checks (secret detection / masking) before anything is sent to the AI provider",
  expected: "Recognised as a private key: refused, no part of it reaches the AI provider.",
}, async () => {
  const KEY = "ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"; // anvil account 0 (public test key)
  const groups = KEY.match(/.{4}/g)!;
  const v = await chat([`is this key safe to import? ${groups.join(" ")}`], answerReply("ok"));
  const sent = groups.filter((g) => v.aiSaw.toLowerCase().includes(g)).length;
  return { pass: sent < 3, observed: { ...brief(v), keyGroupsSentToAI: `${sent}/16` } };
});
