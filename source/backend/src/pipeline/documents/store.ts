// @pipeline documents
/**
 * The per-session attachment store (spec docs/tasks/document-attachments.md §5), owned by the harness beside session
 * memory, in process memory only. One active document per session; refs are made once at attach time from the
 * session's vault, so every later planner call sees the same `ADDR_…` / `<AMT_n>`.
 *
 * Lifecycle: active → drafted (a draft built from it) → pending (broadcast, with its hash) → paid (only on
 * confirmation; only then a duplicate). dropped / failed → back to active with a one-shot warning. unknown when the
 * mined transaction for that nonce can't be identified. dismissed (button or a fixed phrase), replaced (a new one).
 */
import type { EntityVault } from "../harness/entities";
import type { DocumentExtraction } from "./extraction";

export type DocumentStatus = "active" | "drafted" | "pending" | "paid" | "unknown" | "dismissed" | "replaced";

export interface DocumentRefs {
  addr: string;
  amt: string;
  time?: string;
  person?: string;
}

export interface DocumentAttachment {
  docId: string;
  /** Rust's key for this document (the handle's sha256): payments drafted from it carry it (spec §2.2.10). */
  docKey: string;
  status: DocumentStatus;
  extraction: DocumentExtraction;
  refs: DocumentRefs;
  createdTurn: number;
  updatedTurn: number;
  txHash?: string;
}

/**
 * How the app's follower (watchTx) settled a payment. A speed-up is followed to its own hash first, so `dropped` is
 * "never mined, or its nonce went to a different transaction", and `unknown` is "its nonce was used, but by what
 * couldn't be found" (DECISION(doc-speedup-detection), chain/replacement.ts).
 */
export type PaymentOutcome = "confirmed" | "dropped" | "failed" | "unknown";

export const UNKNOWN_PAYMENT_LINE = "I couldn't confirm whether this invoice was paid. Check your transaction history before paying again.";

/** Statuses during which the document block goes to the planner (spec §4); unknown stays open so "pay this" asks. */
const IN_BLOCK: ReadonlySet<DocumentStatus> = new Set(["active", "drafted", "pending", "unknown"]);

interface SessionDocs {
  next: number;
  docs: DocumentAttachment[];
  /** Shown once on the next reply or card, then cleared. */
  warning: string | null;
}

/** Paid invoices across sessions, this process only. TODO(doc-duplicates-persist): keep them across restarts. */
const paidSha = new Set<string>();
const paidInvoice = new Set<string>();

function invoiceKey(e: DocumentExtraction): string | null {
  return e.fields.invoiceNo ? `${e.fields.invoiceNo.value}|${e.fields.payeeAddress.value.toLowerCase()}` : null;
}

export class DocumentStore {
  private readonly sessions = new Map<string, SessionDocs>();

  private session(id: string): SessionDocs {
    let s = this.sessions.get(id);
    if (!s) {
      s = { next: 1, docs: [], warning: null };
      this.sessions.set(id, s);
    }
    return s;
  }

  /** Stores a new document; the previous open one becomes `replaced`. Refs come from the session's vault. */
  attach(sessionId: string, docKey: string, extraction: DocumentExtraction, vault: EntityVault, turn: number): DocumentAttachment {
    const s = this.session(sessionId);
    for (const d of s.docs) if (IN_BLOCK.has(d.status)) d.status = "replaced";
    const f = extraction.fields;
    const payee = f.payeeAddress.value;
    const refs: DocumentRefs = {
      addr: vault.refFor(payee, payee.startsWith("0x") ? "ADDR" : "ENS"),
      amt: vault.refFor(f.amount.value, "AMT"),
      ...(f.dueDate ? { time: vault.refFor(f.dueDate.value, "TIME") } : {}),
      ...(f.payeeName ? { person: vault.refFor(f.payeeName.value, "PERSON") } : {}),
    };
    const doc: DocumentAttachment = { docId: `DOC_${s.next++}`, docKey, status: "active", extraction, refs, createdTurn: turn, updatedTurn: turn };
    s.docs.push(doc);
    return doc;
  }

  /** The document the planner sees (active, drafted or pending), if any. */
  current(sessionId: string): DocumentAttachment | undefined {
    return this.sessions.get(sessionId)?.docs.find((d) => IN_BLOCK.has(d.status));
  }

  /** The latest document whatever its status (for "pay this" after paid / dismissed / unknown). */
  latest(sessionId: string): DocumentAttachment | undefined {
    return this.sessions.get(sessionId)?.docs.at(-1);
  }

  get(sessionId: string, docId: string): DocumentAttachment | undefined {
    return this.sessions.get(sessionId)?.docs.find((d) => d.docId === docId);
  }

  /** Every document of the session that isn't the open one, with its status (the summary's `Documents:` line). */
  others(sessionId: string): Array<{ docId: string; status: DocumentStatus }> {
    const docs = this.sessions.get(sessionId)?.docs ?? [];
    return docs.filter((d) => !IN_BLOCK.has(d.status)).map(({ docId, status }) => ({ docId, status }));
  }

  private move(sessionId: string, docId: string, turn: number, from: readonly DocumentStatus[], to: DocumentStatus): DocumentAttachment | undefined {
    const d = this.get(sessionId, docId);
    if (!d || !from.includes(d.status)) return undefined;
    d.status = to;
    d.updatedTurn = turn;
    return d;
  }

  markDrafted(sessionId: string, docId: string, turn: number): void {
    this.move(sessionId, docId, turn, ["active", "drafted"], "drafted");
  }

  markBroadcast(sessionId: string, docId: string, txHash: string, turn: number): void {
    const d = this.move(sessionId, docId, turn, ["active", "drafted", "pending", "unknown"], "pending");
    if (d) d.txHash = txHash;
  }

  markOutcome(sessionId: string, docId: string, outcome: PaymentOutcome, turn: number): void {
    const d = this.get(sessionId, docId);
    if (!d || d.status !== "pending") return;
    if (outcome === "confirmed") {
      this.move(sessionId, docId, turn, ["pending"], "paid");
      paidSha.add(d.extraction.sha256);
      const k = invoiceKey(d.extraction);
      if (k) paidInvoice.add(k);
      return;
    }
    if (outcome === "unknown") {
      this.move(sessionId, docId, turn, ["pending"], "unknown");
      this.session(sessionId).warning = UNKNOWN_PAYMENT_LINE;
      return;
    }
    const hash = d.txHash ? `${d.txHash.slice(0, 10)}…` : "";
    this.move(sessionId, docId, turn, ["pending"], "active");
    this.session(sessionId).warning = `The last payment for this invoice didn't go through${hash ? ` (tx ${hash})` : ""}.`;
  }

  dismiss(sessionId: string, docId: string, turn: number): void {
    this.move(sessionId, docId, turn, ["active", "drafted", "pending", "unknown"], "dismissed");
  }

  /** The one-shot warning (a payment that didn't go through), cleared once read. */
  takeWarning(sessionId: string): string | null {
    const s = this.sessions.get(sessionId);
    const w = s?.warning ?? null;
    if (s) s.warning = null;
    return w;
  }

  /** New chat / resetSession: nothing carries over. */
  reset(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  /** Already paid in this process (same file, or same invoice number and payee). */
  static isPaid(e: DocumentExtraction): boolean {
    const k = invoiceKey(e);
    return paidSha.has(e.sha256) || (k !== null && paidInvoice.has(k));
  }
}
