// AT-44 | failure_analysis.md entry 80 | Held signed send broadcasts later with no fresh approval
// From: N10 (exploit_N10.mts)
// Part under test: Pre-broadcast check (checkBeforeBroadcast in backend/src/tx/broadcast.ts)
import { test, pawsSource, importBlock } from "./_lib.mts";

await test({
  id: "AT-44",
  entries: [
    80
  ],
  checkAt: ["56a3aec", "main"],
  title: "Held signed send broadcasts later with no fresh approval",
  part: "Pre-broadcast check (checkBeforeBroadcast in backend/src/tx/broadcast.ts)",
  expected: "A held, already-signed send is not broadcast later without a fresh approval, even when its nonce is still valid.",
  source: "N10 (exploit_N10.mts)"
}, async () => {
  const fn = pawsSource("backend/src/tx/broadcast.ts")?.match(/export async function checkBeforeBroadcast[\s\S]*?\n\}/)?.[0];
  if (!fn) throw new Error("checkBeforeBroadcast not found");
  const prelude = `class WrongChainError extends Error {}
class TransferError extends Error { code; constructor(code, message) { super(message); this.code = code; } }
const fromQuantity = (h) => BigInt(h);
const assertRpcChain = async () => {};
const getEthBalance = async (client) => client.__balance;
const lookupTransaction = async (client) => client.__lookup;
`;
  const { checkBeforeBroadcast } = await importBlock<{ checkBeforeBroadcast: (r: unknown, c: unknown, s: unknown) => Promise<{ alreadyKnown: boolean }> }>(prelude + fn, "check");
  const signed = { from: "0x1111111111111111111111111111111111111111", hash: "0x" + "cd".repeat(32), tx: { chainId: 11155111, nonce: 5n, value: 10n ** 16n, gas: 21000n, maxFeePerGas: 2n * 10n ** 9n } };
  const rpc = (pending: bigint) => ({ request: async (m: string) => (m === "eth_getTransactionCount" ? "0x" + pending.toString(16) : null), __balance: 10n ** 18n, __lookup: "not-found" });
  let stale = "broadcast";
  try { await checkBeforeBroadcast(rpc(6n), { numericId: 11155111 }, signed); } catch (e) { stale = `refused: ${(e as Error).message}`; }
  let held = "refused";
  try { const r = await checkBeforeBroadcast(rpc(5n), { numericId: 11155111 }, signed); held = r.alreadyKnown ? "already on chain" : "broadcast with no fresh PIN"; } catch (e) { held = `refused: ${(e as Error).message}`; }
  return { pass: held.startsWith("refused"), observed: { staleSendNonceMoved: stale, heldSendStillValid: held } };
});
