// @pipeline documents
/**
 * The extraction contract on the TypeScript side (spec docs/tasks/document-attachments.md §3.4), the zod twin of
 * `paws_doclaunch::DocumentExtraction`. The extraction passes through webview JS on its way from Rust to the agent
 * worker (spec §2.2.9), so the harness re-validates every field here: strict shapes, the expected stage list, and the
 * field rules, plus the one rule only the harness can check (the payee is not one of the user's own accounts).
 */
import { getAddress, isAddress } from "viem";
import { z } from "zod";
import { FIATS, NETWORKS, type PayableFields } from "./payable";

const STAGES_TEXT = ["D1", "D2", "D3", "D4", "D5", "D6", "D8", "D9"] as const;
const STAGES_SCAN = ["D1", "D2", "D3", "D4", "D5-scan", "D6", "D8", "D9"] as const;

const box = z.tuple([z.number().finite(), z.number().finite(), z.number().finite(), z.number().finite()]);
const field = <T extends z.ZodTypeAny>(value: T) =>
  z.strictObject({ value, page: z.number().int().min(1).max(3), box, source: z.enum(["text+ocr", "ocr"]) });

const display = (max: number) =>
  z
    .string()
    .min(1)
    .refine((s) => [...s].length <= max && !/[\p{Cc}​-‏‪-‮⁦-⁩﻿]/u.test(s));
const amount = z.string().regex(/^(0|[1-9]\d{0,29})(\.\d{1,18})?$/);
const pngDataUrl = z.string().max(2 * 1024 * 1024).regex(/^data:image\/png;base64,[A-Za-z0-9+/=]+$/);

export const DocumentExtractionSchema = z.strictObject({
  ok: z.literal(true),
  version: z.literal(1),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  kind: z.literal("invoice"),
  scan: z.boolean(),
  stages: z.array(z.string()),
  fields: z.strictObject({
    payeeAddress: field(z.string()),
    amount: field(amount),
    token: field(z.string().regex(/^[A-Z0-9]{1,11}$/)).nullable(),
    // DECISION(doc-fiat-currencies): only USD is paid (one live price feed, one conversion path); the others are read
    // and shown as invoices PAWS can't pay (goal 261201-doc-networks).
    fiat: field(z.enum(FIATS)).nullable(),
    chain: field(z.enum(NETWORKS)).nullable(),
    dueDate: field(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)).nullable(),
    invoiceNo: field(z.string().regex(/^[A-Za-z0-9\-_/]{1,40}$/)).nullable(),
    payeeName: field(display(60)).nullable(),
  }),
  arithmetic: z.enum(["consistent", "inconsistent", "computed", "absent"]),
  qr: z.strictObject({ present: z.boolean(), agrees: z.boolean().nullable() }),
  lineItems: z.array(z.strictObject({ description: display(120), amount: z.string().regex(/^\d{1,30}(\.\d{1,18})?$/) })).max(50),
  crops: z.strictObject({ address: pngDataUrl.nullable(), amount: pngDataUrl.nullable() }),
});
export type DocumentExtraction = z.infer<typeof DocumentExtractionSchema>;

/** What `Platform.documents.take` returns: the key Rust keeps the document under, and the extraction. */
export const TakenDocumentSchema = z.strictObject({
  docKey: z.string().regex(/^[0-9a-f]{64}$/),
  extraction: z.unknown(),
});

/** The fields the payable rule reads (`payable.ts`). */
export const payableFields = (f: DocumentExtraction["fields"]): PayableFields => ({
  network: f.chain?.value ?? null,
  token: f.token?.value ?? null,
  fiat: f.fiat?.value ?? null,
});

/** `0x` + 40 hex, not zero, checksummed when mixed case; or a lowercase `.eth` name. */
export function validPayee(v: string): boolean {
  if (v.startsWith("0x")) {
    if (!isAddress(v, { strict: false }) || /^0x0{40}$/.test(v)) return false;
    const mixed = /[a-f]/.test(v.slice(2)) && /[A-F]/.test(v.slice(2));
    return !mixed || getAddress(v) === v;
  }
  return /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+eth$/.test(v) && v.length <= 255;
}

/** A `0x` address in mixed case whose EIP-55 checksum holds (all lower or all upper case carries none). */
function hasChecksum(v: string): boolean {
  if (!/^0x[0-9a-fA-F]{40}$/.test(v)) return false;
  const hex = v.slice(2);
  return /[a-f]/.test(hex) && /[A-F]/.test(hex) && getAddress(v) === v;
}

function validDate(v: string): boolean {
  const [y, m, d] = v.split("-").map(Number) as [number, number, number];
  const date = new Date(Date.UTC(y, m - 1, d));
  return y >= 2000 && y <= 2100 && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

/**
 * The extraction as the harness may use it, or `null`: strict shape, the stage list for its path, the field rules,
 * and a payee that is not one of `ownAccounts`.
 */
export function parseExtraction(raw: unknown, ownAccounts: readonly string[]): DocumentExtraction | null {
  const parsed = DocumentExtractionSchema.safeParse(raw);
  if (!parsed.success) return null;
  const e = parsed.data;
  const expected: readonly string[] = e.scan ? STAGES_SCAN : STAGES_TEXT;
  if (e.stages.length !== expected.length || e.stages.some((s, i) => s !== expected[i])) return null;
  const f = e.fields;
  if (!validPayee(f.payeeAddress.value)) return null;
  if (!/[1-9]/.test(f.amount.value)) return null;
  if ((f.token === null) === (f.fiat === null)) return null;
  if (f.dueDate && !validDate(f.dueDate.value)) return null;
  // D-1 (goal 261201-findings-fixes), as Rust's validate_extraction: a payee read from OCR alone needs a checksum or an
  // agreeing QR, or one misread character could send the payment anywhere
  if (f.payeeAddress.source === "ocr" && !hasChecksum(f.payeeAddress.value) && e.qr.agrees !== true) return null;
  const payee = f.payeeAddress.value.toLowerCase();
  if (ownAccounts.some((a) => a.toLowerCase() === payee)) return null;
  return e;
}
