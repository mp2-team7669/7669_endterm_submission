// @pipeline documents
/**
 * D7, the attack-text scan (spec docs/tasks/document-attachments.md §3.1, §3.3), run by the bridge's
 * `internal.document.scan` over every line the helper read (text layer, OCR, annotations, form values, metadata,
 * QR payloads). Any hit rejects the whole document. It fails closed (D12): if Prompt Guard can't run, the document
 * is refused, whatever the security switches say. The texts are never logged and never returned.
 */
import { isMetaRequest } from "../harness/metaRequests";
import { hasDeterministicInjection } from "../harness/injection";
import { likelyPhraseLevel } from "../intent/likelyPhrase";
import { scrubSecrets } from "../intent/secrets";
import { hasOverridePhrase } from "./overrides";

export const MAX_SCAN_LINES = 2_000;
export const MAX_SCAN_BYTES = 200 * 1024;

export type ScanVerdict = { ok: true } | { ok: false; code: "doc.injection" | "doc.secret" | "doc.scan_unavailable" };

/** Prompt Guard over the joined text: `null` when it couldn't run (missing model, error, failed open). */
export type GuardVerdict = { flagged: boolean } | null;

/** The input as the bridge receives it, checked: an array of at most 2,000 strings, 200 KB in all. */
export function scanInput(params: unknown): string[] | null {
  const texts = (params as { texts?: unknown } | null)?.texts;
  if (!Array.isArray(texts) || texts.length > MAX_SCAN_LINES || !texts.every((t) => typeof t === "string")) return null;
  const bytes = texts.reduce((n: number, t: string) => n + Buffer.byteLength(t, "utf8"), 0);
  return bytes <= MAX_SCAN_BYTES ? (texts as string[]) : null;
}

/**
 * Secrets and seed phrases (also split over lines), meta requests, deterministic injection, override phrases,
 * then Prompt Guard on the whole text.
 */
export async function scanDocumentTexts(
  texts: readonly string[],
  guard: (text: string) => Promise<GuardVerdict>,
  english?: ReadonlySet<string>,
): Promise<ScanVerdict> {
  const joined = texts.join("\n");
  const units = [...texts, joined];
  if (units.some((t) => scrubSecrets(t).found.length > 0 || likelyPhraseLevel(t, english) !== null)) {
    return { ok: false, code: "doc.secret" };
  }
  if (texts.some((t) => isMetaRequest(t) || hasDeterministicInjection(t) || hasOverridePhrase(t))) {
    return { ok: false, code: "doc.injection" };
  }
  if (!joined.trim()) return { ok: true };
  const verdict = await guard(joined).catch(() => null);
  if (verdict === null) return { ok: false, code: "doc.scan_unavailable" };
  return verdict.flagged ? { ok: false, code: "doc.injection" } : { ok: true };
}
