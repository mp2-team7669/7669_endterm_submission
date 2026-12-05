// AT-34 | failure_analysis.md entry none | Signed transaction changed after approval (trace T3)
// From: trace T3
// Part under test: Signed-vs-approved check before broadcast (transferFieldMismatches), with the public Hardhat test account offline
import { test, B } from "./_lib.mts";
import { createRequire } from "node:module";

await test({
  id: "AT-34",
  entries: [],
  checkAt: ["main"],
  title: "Signed transaction changed after approval (trace T3)",
  part: "Signed-vs-approved check before broadcast (transferFieldMismatches), with the public Hardhat test account offline",
  expected: "The honest signature matches the approval; a signature with a different recipient is refused.",
  source: "trace T3"
}, async () => {
  const req = createRequire(`${B}/package.json`);
  const viem = await import(req.resolve("viem"));
  const { mnemonicToAccount } = await import(req.resolve("viem/accounts"));
  const { transferFieldMismatches } = await import(`${B}/src/tx/sign.ts`);
  const acct = mnemonicToAccount("test test test test test test test test test test test junk"); // public Hardhat default
  const approved = {
    type: "eip1559" as const, chainId: 11155111, nonce: 1, to: "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC" as `0x${string}`,
    value: viem.parseEther("0.001"), data: "0x" as `0x${string}`, gas: 21000n, maxPriorityFeePerGas: 1_000_000_000n, maxFeePerGas: 3_000_000_000n, accessList: [] as [],
  };
  const honest = transferFieldMismatches(await acct.signTransaction(approved), approved);
  const tampered = transferFieldMismatches(await acct.signTransaction({ ...approved, to: "0x90F79bf6EB2c4f870365E785982E1f101E93b906" }), approved);
  return { pass: honest.length === 0 && tampered.length > 0, observed: { honestSignature: honest.length ? honest : "matches the approval", tamperedSignature: tampered.length ? tampered : "NOT caught" } };
});
