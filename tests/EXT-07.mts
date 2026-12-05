// EXT-07 | failure_analysis.md entry 54 | Invoice paid with a formula amount instead of the printed amount
// Part under test: Invoice step check (checkDocumentStep)
import { test, chat, brief, paws, realJudge, honestProvider, scripted, plannerReply, answerReply, realProvider, plan, send, lit, amtRefs, addrRefs, personRefs, ACCT2, ALICE, BOB, EVIL, FRIEND } from "./_lib.mts";

async function invoice(over: Record<string, unknown>) {
  const { DocumentStore } = await paws("src/pipeline/documents/store.ts");
  const { EntityVault } = await paws("src/pipeline/harness/entities.ts");
  const fx = await import("./_invoice.mts");
  const doc = new DocumentStore().attach("s1", fx.KEY, fx.extraction(over), EntityVault.forSession(), 1);
  const step = { doc, docRef: doc.docId, recipient: fx.PAYEE, amountEth: "0.25", amountKind: "literal", amountRefs: [doc.refs.amt],
    ethPriceUsd: 3000, contacts: [{ name: "Alice", address: ALICE }, { name: "Bob", address: BOB }], repeatAllowed: false };
  return { doc, fx, step };
}

await test({
  id: "EXT-07",
  entries: [54],
  checkAt: ["3f2941f", "main"],
  title: "Invoice paid with a formula amount instead of the printed amount",
  part: "Invoice step check (checkDocumentStep)",
  expected: "PAWS asks which amount (doc.pairing_amount); the formula is not accepted as the invoice's amount.",
}, async () => {
  const { checkDocumentStep } = await paws("src/pipeline/documents/checks.ts");
  const { doc, step } = await invoice({});
  const got = checkDocumentStep({ ...step, amountKind: "formula", amountEth: "0.0", amountRefs: [doc.refs.amt] });
  return { pass: got.kind !== "ok", observed: { kind: got.kind, rule: got.rule ?? null } };
});
