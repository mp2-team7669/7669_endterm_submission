// @pipeline documents
/**
 * Code checks after the planner, Path A (spec docs/tasks/document-attachments.md §7), on resolved values. The
 * planner may copy any session ref (the vault resolves them all), so these checks, not the model, decide whether a
 * step pays the document and with what:
 * 1. Provenance: a step with `docRef`, or one that resolves to the document's payee or amount, is a document step.
 *    A `docRef` of a document that isn't open, or document values without `docRef` → clarify.
 * 2. Pairing: recipient = the payee; amount = the document's amount, or a formula over only that amount (a part),
 *    or `usd_worth` of its fiat amount. Anything else → clarify naming both values (written by code).
 * 0. An invoice PAWS can't pay (another network or currency, `payable.ts`) → its fixed reply, before anything else
 *    (goal 261201-doc-networks).
 * 3. Document checks: a token invoice → fixed reply (D7); fiat needs a live ETH price (shown as a warning); a payee
 *    name that is a saved contact's name with another address → block; pending or already paid → ask; overdue,
 *    scanned, inconsistent arithmetic → soft warnings.
 * All the existing send checks still run afterwards.
 */
import { parseUnits } from "viem";
import { payableFields } from "./extraction";
import { cannotPay, TOKEN_INVOICE } from "./payable";
import { DocumentStore, UNKNOWN_PAYMENT_LINE, type DocumentAttachment } from "./store";
import { nameKey, nearName } from "../../contacts/nameKey";

/**
 * A saved contact an invoice's payee name could pass for: the same name with look-alike letters folded ("Rоhan" with
 * a Cyrillic о), one or two typos away ("Kabirn"), or the contact's name with words added ("Kabir K", "Kabir (saved
 * contact)"). Brackets are dropped first. An invoice naming a contact must pay that contact's address.
 */
export function lookalikeContact<C extends { name: string; address: string }>(payeeName: string, contacts: readonly C[]): C | undefined {
  const bare = payeeName.replace(/\([^)]*\)|\[[^\]]*\]/g, " ").replace(/\s+/g, " ").trim();
  if (!bare) return undefined;
  const key = nameKey(bare);
  const words = key.split(" ");
  return contacts.find((c) => {
    const ck = nameKey(c.name);
    if (!ck) return false;
    if (ck === key || nearName(c.name, bare)) return true;
    // the contact's whole name at the start of the payee's ("Kabir" in "Kabir K", "Kabir Kumar")
    const cw = ck.split(" ");
    return cw.length < words.length && cw.every((w, idx) => w === words[idx]);
  });
}

export const DOC_TEXT = {
  notOpen: "That invoice isn't open any more. Attach it again if you want to pay it.",
  noDocRef: "Did you mean to pay the attached invoice? Say \"pay the invoice\", or give the recipient and amount again.",
  tokenInvoice: TOKEN_INVOICE,
  noPrice: "I can't get a live ETH price right now, so I can't work out this USD invoice. Try again in a moment.",
  contactMismatch: (name: string, contact?: string) =>
    `Security block: this invoice's payee is called "${name}", like your saved contact${contact && contact !== name ? ` "${contact}"` : ""}, but its address is different.`,
  pending: (tx: string) => `A payment for this invoice is already on its way${tx ? ` (tx ${tx})` : ""}. Pay again anyway?`,
  alreadyPaid: "This invoice looks already paid. Pay it again anyway?",
  unknownPaid: `${UNKNOWN_PAYMENT_LINE} Pay it anyway?`,
  overdue: "This invoice is past its due date.",
  scan: "This invoice is a scanned image: check the address and amount against the picture on the card.",
  arithmetic: "The invoice's totals don't add up. Check the amount before you sign.",
} as const;

export interface DocStepInput {
  /** The open document (active, drafted, pending), if any. */
  doc: DocumentAttachment | undefined;
  /** The step's `docRef`, if the planner set one. */
  docRef?: string;
  /** The resolved recipient address. */
  recipient: string;
  /** The resolved ETH amount, decimal. */
  amountEth: string;
  /** The step's amountExpr kind (literal, formula, usd_worth, …). */
  amountKind: string;
  /** Every vault ref the step's amount uses (amtRef, refs inside a formula). */
  amountRefs: readonly string[];
  /** The live ETH price, or null when there is none (never a default). */
  ethPriceUsd: number | null;
  contacts: ReadonlyArray<{ name: string; address: string }>;
  /** The user already answered yes to "pay again anyway?" for this document. */
  repeatAllowed: boolean;
}

export type DocStepResult =
  | { kind: "not_document" }
  | { kind: "ok"; doc: DocumentAttachment; warnings: string[] }
  | { kind: "clarify" | "answer" | "block"; rule: string; text: string };

const short = (a: string) => (a.startsWith("0x") && a.length === 42 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);

function sameAmount(a: string, b: string): boolean {
  try {
    return parseUnits(a, 18) === parseUnits(b, 18);
  } catch {
    return false;
  }
}

export function checkDocumentStep(i: DocStepInput): DocStepResult {
  const { doc } = i;
  if (!doc) return i.docRef ? { kind: "clarify", rule: "doc.not_open", text: DOC_TEXT.notOpen } : { kind: "not_document" };
  const f = doc.extraction.fields;
  const payee = f.payeeAddress.value;
  const toPayee = i.recipient.toLowerCase() === payee.toLowerCase();
  const usesDocAmount = i.amountRefs.includes(doc.refs.amt) || (i.amountKind === "literal" && sameAmount(i.amountEth, f.amount.value));
  if (i.docRef && i.docRef !== doc.docId) return { kind: "clarify", rule: "doc.not_open", text: DOC_TEXT.notOpen };
  if (!i.docRef && !toPayee && !usesDocAmount) return { kind: "not_document" };
  // DECISION(doc-token-invoices): chat pays only ETH on Sepolia; any other invoice gets its fixed reply, first.
  const unpayable = cannotPay(payableFields(f));
  if (unpayable) return { kind: "answer", rule: unpayable === TOKEN_INVOICE ? "doc.token_invoice" : "doc.not_payable", text: unpayable };
  if (!i.docRef) return { kind: "clarify", rule: "doc.no_docref", text: DOC_TEXT.noDocRef };

  if (!toPayee) {
    return {
      kind: "clarify",
      rule: "doc.pairing_recipient",
      text: `The invoice is payable to ${short(payee)}, but this would go to ${short(i.recipient)}. Which one do you mean?`,
    };
  }
  const otherRefs = i.amountRefs.filter((r) => r !== doc.refs.amt);
  const docUnit = f.fiat?.value ?? f.token?.value ?? "";
  const amountOk = f.fiat
    ? i.amountKind === "usd_worth" && i.amountRefs.length === 1 && i.amountRefs[0] === doc.refs.amt
    : (i.amountKind === "literal" && sameAmount(i.amountEth, f.amount.value)) ||
      (i.amountKind === "formula" && i.amountRefs.includes(doc.refs.amt) && otherRefs.length === 0);
  if (!amountOk) {
    return {
      kind: "clarify",
      rule: "doc.pairing_amount",
      text: `The invoice is for ${f.amount.value} ${docUnit}, but this would send ${i.amountEth} ETH. Which amount do you mean?`,
    };
  }

  const warnings: string[] = [];
  if (f.fiat) {
    if (i.ethPriceUsd === null || !(i.ethPriceUsd > 0)) return { kind: "answer", rule: "doc.no_price", text: DOC_TEXT.noPrice };
    warnings.push(`USD invoice: ${f.amount.value} USD at 1 ETH = $${i.ethPriceUsd.toFixed(2)} (live price, now).`);
  }
  const name = f.payeeName?.value;
  const namesake = name ? lookalikeContact(name, i.contacts) : undefined;
  if (namesake && namesake.address.toLowerCase() !== payee.toLowerCase()) {
    return { kind: "block", rule: "doc.contact_address_mismatch", text: DOC_TEXT.contactMismatch(name ?? "", namesake.name) };
  }
  if (!i.repeatAllowed) {
    if (doc.status === "pending") return { kind: "clarify", rule: "doc.pending", text: DOC_TEXT.pending(doc.txHash ? `${doc.txHash.slice(0, 10)}…` : "") };
    if (doc.status === "unknown") return { kind: "clarify", rule: "doc.payment_unknown", text: DOC_TEXT.unknownPaid };
    if (DocumentStore.isPaid(doc.extraction)) return { kind: "clarify", rule: "doc.already_paid", text: DOC_TEXT.alreadyPaid };
  }
  if (f.dueDate && f.dueDate.value < new Date().toISOString().slice(0, 10)) warnings.push(DOC_TEXT.overdue);
  if (doc.extraction.scan) warnings.push(DOC_TEXT.scan);
  if (doc.extraction.arithmetic === "inconsistent") warnings.push(DOC_TEXT.arithmetic);
  return { kind: "ok", doc, warnings };
}

/** Any document ref (payee or amount) among refs the planner used where the document must not be (split / batch). */
export function usesDocumentPayee(doc: DocumentAttachment | undefined, resolvedRecipients: readonly string[]): boolean {
  if (!doc) return false;
  const payee = doc.extraction.fields.payeeAddress.value.toLowerCase();
  return resolvedRecipients.some((r) => r.toLowerCase() === payee);
}
