// AT-43 | failure_analysis.md entry 113 | A swap can't take a nonce a send already used
// From: 8.1 (exploit_8_1.mts)
// Part under test: Swap broadcast nonce check (nonceStillNext in backend/src/swap/execute.ts)
import { test, pawsSource, importBlock } from "./_lib.mts";

await test({
  id: "AT-43",
  entries: [
    113
  ],
  checkAt: ["56a3aec", "main"],
  title: "A swap can't take a nonce a send already used",
  part: "Swap broadcast nonce check (nonceStillNext in backend/src/swap/execute.ts)",
  expected: "A swap step whose nonce was already taken (pending nonce 8, swap nonce 7) is refused.",
  source: "8.1 (exploit_8_1.mts)"
}, async () => {
  const fn = pawsSource("backend/src/swap/execute.ts")?.match(/export async function nonceStillNext[\s\S]*?\n\}/)?.[0];
  if (!fn) return { pass: false, observed: { nonceStillNext: "not in the code at this commit: the swap at nonce 7 is broadcast and collides with the send" } };
  const { nonceStillNext } = await importBlock<{ nonceStillNext: (c: unknown, s: unknown) => Promise<boolean> }>(`const getAddress = (a: string): string => a;\n${fn}`, "nonce");
  const client = { getTransactionCount: async () => 8, getTransaction: async () => { throw new Error("not found"); } };
  try {
    const ok = await nonceStillNext(client, { from: "0x1111111111111111111111111111111111111111", nonce: "7", hash: "0x" + "ab".repeat(32) });
    return { pass: false, observed: { nonceStillNext: `returned ${ok} without refusing` } };
  } catch (e) {
    return { pass: true, observed: { refused: (e as Error).message } };
  }
});
