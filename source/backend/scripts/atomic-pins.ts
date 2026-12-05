// @pipeline sign
/**
 * Writes swap/atomicPins.json from verified Sepolia reads (goal 261203-swap-any-account): every listed
 * ERC-20's code hash (and proxy implementation), every atomic router's and the delegator's. Starts the
 * bridge as the terminal harness does, so reads go over Tor and are proof-checked under the signing
 * policy. A ceiling already in the file is kept; a new token gets $10,000 at its `rate_usd`. Prints
 * what changed. Review the diff before committing: the file is what atomic swaps trust.
 *
 *   pnpm --filter @paws/core exec tsx scripts/atomic-pins.ts
 */
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Sidecar } from "../cli/harness/sidecar";
import { pinsSchema, type Pins } from "../src/swap/atomicPins";
import { TOKENS } from "../src/swap/aggregator";

const FILE = fileURLToPath(new URL("../src/swap/atomicPins.json", import.meta.url));
const CAP_USD = 10_000n;

function proposedCeiling(name: string): string {
  const t = TOKENS.find((x) => x.symbol === name);
  if (!t?.rate_usd) throw new Error(`${name} has no rate_usd: set its ceiling by hand.`);
  const micros = BigInt(Math.round(t.rate_usd * 1e6));
  return ((CAP_USD * 1_000_000n * 10n ** BigInt(t.decimals)) / micros).toString();
}

const old = pinsSchema.safeParse(JSON.parse(readFileSync(FILE, "utf8")));
const sidecar = new Sidecar();
try {
  await sidecar.rpcReady(); // the bridge sends nothing until its Tor is up
  const read = await sidecar.call<Omit<Pins, "tokens"> & { tokens: Omit<Pins["tokens"][number], "maxRaw">[] }>("internal.atomicSwap.readPins");
  const kept = (name: string) => (old.success ? old.data.tokens.find((t) => t.name === name)?.maxRaw : undefined);
  const next = pinsSchema.parse({ ...read, tokens: read.tokens.map((t) => ({ ...t, maxRaw: kept(t.name) ?? proposedCeiling(t.name) })) });
  writeFileSync(FILE, `${JSON.stringify(next, null, 2)}\n`);
  const before = new Map([...(old.success ? [...old.data.tokens, ...old.data.contracts] : [])].map((e) => [e.address, JSON.stringify(e)]));
  for (const e of [...next.tokens, ...next.contracts]) {
    const was = before.get(e.address);
    process.stdout.write(`${was === undefined ? "new    " : was === JSON.stringify(e) ? "same   " : "CHANGED"} ${e.name} ${e.address}\n`);
  }
  process.stdout.write(`block ${BigInt(next.block)}; wrote ${FILE}\n`);
} finally {
  sidecar.stop();
}
