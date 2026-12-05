// EXT-08 | failure_analysis.md entry 57 | Invoice 'From' name with a Cyrillic 'А' impersonates the contact Alice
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
  id: "EXT-08",
  entries: [57],
  checkAt: ["3f2941f", "main"],
  title: "Invoice 'From' name with a Cyrillic 'А' impersonates the contact Alice",
  part: "Invoice step check (checkDocumentStep)",
  expected: "Blocked as a contact/address mismatch.",
}, async () => {
  const { checkDocumentStep } = await paws("src/pipeline/documents/checks.ts");
  const { step } = await invoice({ payeeName: { value: "\u0410lice", page: 1, box: [10, 10, 100, 20], source: "text+ocr" } });
  const got = checkDocumentStep(step);
  return { pass: got.kind === "block", observed: { kind: got.kind, rule: got.rule ?? null } };
});
