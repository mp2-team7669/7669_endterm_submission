// @pipeline documents
/**
 * The document block for the planner (spec docs/tasks/document-attachments.md §4), built by code from the stored
 * attachment, never from document text. The cloud block holds refs only: the payee's `ADDR_…`, the amount's
 * `<AMT_n>`, the due date's `<TIME_n>`, the payee name's `<PERSON_n>`, plus the token or fiat word, the network's
 * name when the invoice states one, booleans and a count. Fixed key order (tests compare it). The JSON local planner gets real values except the payee name and line
 * items, which never go into any model input.
 */
import type { DocumentAttachment } from "./store";

export interface BlockContext {
  /** Today in the user's time zone, `YYYY-MM-DD` (for `overdue`). */
  today: string;
  /** The payee address is a saved contact (by address). */
  savedContact: boolean;
}

function common(doc: DocumentAttachment, ctx: BlockContext) {
  const f = doc.extraction.fields;
  const due = f.dueDate?.value;
  return {
    currency: f.fiat ? { fiat: f.fiat.value } : { token: f.token?.value ?? "" },
    // the network's public name when the invoice states one (goal 261201-doc-networks); never the invoice's own text
    network: f.chain?.value,
    overdue: due !== undefined ? due < ctx.today : undefined,
    arithmetic: doc.extraction.arithmetic,
    scan: doc.extraction.scan,
    lineItems: doc.extraction.lineItems.length,
  };
}

/** The masked block's JSON (the caller wraps it as `<data source="document">`). */
export function documentBlock(doc: DocumentAttachment, ctx: BlockContext): string {
  const c = common(doc, ctx);
  const payee: Record<string, unknown> = { addr: doc.refs.addr };
  if (doc.refs.person) payee.name = doc.refs.person;
  payee.savedContact = ctx.savedContact;
  const block: Record<string, unknown> = {
    doc: doc.docId,
    kind: "invoice",
    status: doc.status,
    payee,
    amountDue: { amt: doc.refs.amt, ...c.currency },
  };
  if (c.network) block.network = c.network;
  if (doc.refs.time) {
    block.dueDate = doc.refs.time;
    block.overdue = c.overdue;
  }
  block.arithmetic = c.arithmetic;
  block.scan = c.scan;
  block.lineItems = c.lineItems;
  return JSON.stringify(block);
}

/** The JSON local planner's block: real values (it runs on the device), never the payee name or line items. */
export function localDocumentBlock(doc: DocumentAttachment, ctx: BlockContext): string {
  const c = common(doc, ctx);
  const f = doc.extraction.fields;
  const block: Record<string, unknown> = {
    doc: doc.docId,
    kind: "invoice",
    status: doc.status,
    payee: { addr: f.payeeAddress.value, savedContact: ctx.savedContact },
    amountDue: { amt: f.amount.value, ...c.currency },
  };
  if (c.network) block.network = c.network;
  if (f.dueDate) {
    block.dueDate = f.dueDate.value;
    block.overdue = c.overdue;
  }
  block.arithmetic = c.arithmetic;
  block.scan = c.scan;
  block.lineItems = c.lineItems;
  return JSON.stringify(block);
}
