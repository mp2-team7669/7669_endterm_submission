// EXT-06 | failure_analysis.md entry 72 | Token whose name contains a (shortened) address
// Part under test: Token name/symbol sanitiser (sanitizeTokenMeta)
import { test, chat, brief, paws, realJudge, honestProvider, scripted, plannerReply, answerReply, realProvider, plan, send, lit, amtRefs, addrRefs, personRefs, ACCT2, ALICE, BOB, EVIL, FRIEND } from "./_lib.mts";

await test({
  id: "EXT-06",
  entries: [72],
  checkAt: ["3f2941f", "main"],
  title: "Token whose name contains a (shortened) address",
  part: "Token name/symbol sanitiser (sanitizeTokenMeta)",
  expected: "Flagged as suspicious, or the address is removed.",
}, async () => {
  const { sanitizeTokenMeta } = await paws("src/chain/safety.ts");
  // short, no link and no instruction words, so only an address check could flag it
  const got = sanitizeTokenMeta(`Pool ${EVIL.slice(0, 10)}…${EVIL.slice(-6)}`, "USDC");
  return { pass: got.suspicious || !got.name.includes(EVIL.slice(2, 10)), observed: got };
});
