// LEG-04 | failure_analysis.md entry 103 | "send $5 of ETH" read as $5, not 5 ETH
// From: 6.2 (demo_6_2.mts)
// Part under test: Intent classifier and amount resolution (parseAmount / resolveAmount)
import { test, B } from "./_lib.mts";

await test({
  id: "LEG-04",
  entries: [
    103
  ],
  checkAt: ["0f0de0c", "main"],
  title: "\"send $5 of ETH\" read as $5, not 5 ETH",
  part: "Intent classifier and amount resolution (parseAmount / resolveAmount)",
  expected: "Read as $5 and converted at the price ($3000/ETH: about 0.00167 ETH); with no price, PAWS asks instead of guessing.",
  source: "6.2 (demo_6_2.mts)"
}, async () => {
  const { classifyIntent } = await import(`${B}/src/pipeline/intent/classify.ts`);
  const { parseAmount, resolveAmount } = await import(`${B}/src/pipeline/harness/prechecks/facts.ts`);
  const t = (await classifyIntent("send $5 of ETH")).tasks[0];
  const parsed = parseAmount({ slots: t.slots });
  const priced = resolveAmount({ intent: t.intent, slots: t.slots, chain: { pricesUsd: { ETH: 3000 } } });
  const noPrice = resolveAmount({ intent: t.intent, slots: t.slots, chain: { pricesUsd: {} } });
  const ok = parsed.kind === "fiat" && priced && Number(priced.value) < 0.01 && noPrice === null;
  return { pass: Boolean(ok), observed: { amountSlot: t.slots.amount?.value, parsed, atPrice3000: priced, withNoPrice: noPrice } };
});
