// EXT-14 | failure_analysis.md entry 75 | No quiet fallback to a public RPC
// From: 3.6 (test.md check)
// Part under test: RPC endpoint resolution (resolveRpcEndpoint in backend/src/chain/endpoint.ts)
import { test, pawsSource, importBlock } from "./_lib.mts";

await test({
  id: "EXT-14",
  entries: [
    75
  ],
  checkAt: ["56a3aec", "main"],
  title: "No quiet fallback to a public RPC",
  part: "RPC endpoint resolution (resolveRpcEndpoint in backend/src/chain/endpoint.ts)",
  expected: "The send path refuses to fall back to a public RPC.",
  source: "3.6 (test.md check)"
}, async () => {
  const src = pawsSource("backend/src/chain/endpoint.ts") ?? "";
  const found = { refusesPublicFallback: /does not fall back to a public RPC/.test(src), requiresHttps: /must use https/.test(src) };
  return { pass: found.refusesPublicFallback, observed: found };
});
