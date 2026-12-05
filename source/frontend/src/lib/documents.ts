// @pipeline documents
/**
 * The webview's only document calls (spec docs/tasks/document-attachments.md §2.2): ask Rust to open the native PDF
 * dialog (`document_pick`), ask Rust to check a file dragged onto the window (`document_take_drop`; Rust got its path
 * from the OS), and drop a picked document (`documents_dismiss`). No path, bytes or JSON goes from here; the file and
 * its text never reach the webview; Rust returns a handle and the display card. The reply is checked here (Tauri IPC
 * is a boundary).
 */
import { isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { cannotPay, FIATS, NETWORKS, type FiatCode, type Network } from "@paws/core/documents/payable";
import { native } from "./backend";

/** What the chat shows about a picked invoice (display only; never sent anywhere from the webview). */
export interface PickedCard {
  payeeAddress: string;
  payeeName: string | null;
  amount: string;
  /** The token symbol, or the fiat code (USD, EUR, …). */
  unit: string;
  /** The network the invoice states, or null when it states none. */
  network: Network | null;
  /** Why PAWS can't pay this invoice (another network or currency), or null when it can. */
  cannotPay: string | null;
  /** The invoice's own pixels around the address and the amount (PNG data URLs from Rust), for the user to compare. */
  crops: { address: string | null; amount: string | null };
  dueDate: string | null;
  invoiceNo: string | null;
}

export type PickOutcome =
  | { status: "picked"; handle: string; card: PickedCard }
  | { status: "rejected"; code: string }
  | { status: "cancelled" }
  | { status: "busy" };

/** The tallest crop shown, in pixels: an address line is well under it; a taller one is the document's own art. */
const MAX_CROP_HEIGHT = 300;

/**
 * A crop as Rust sends it: a PNG data URL whose header says it is at most MAX_CROP_HEIGHT pixels tall, or null when
 * there is none; undefined when it is anything else (the whole pick is then refused).
 */
function cropOf(v: unknown): string | null | undefined {
  if (v === null || v === undefined) return null;
  if (typeof v !== "string" || v.length > 2 * 1024 * 1024) return undefined;
  const m = /^data:image\/png;base64,([A-Za-z0-9+/]+={0,2})$/.exec(v);
  if (!m) return undefined;
  let head: string;
  try {
    head = atob(m[1]!.slice(0, 32));
  } catch {
    return undefined;
  }
  // PNG signature, then the IHDR chunk: width and height as big-endian 32-bit numbers at bytes 16-23
  if (head.slice(1, 4) !== "PNG" || head.slice(12, 16) !== "IHDR") return undefined;
  const height = [20, 21, 22, 23].reduce((n, i) => n * 256 + head.charCodeAt(i), 0);
  return height > 0 && height <= MAX_CROP_HEIGHT ? v : undefined;
}

const obj = (v: unknown): Record<string, unknown> | null => (typeof v === "object" && v !== null ? (v as Record<string, unknown>) : null);
const fieldValue = (v: unknown): string | null => {
  const value = obj(v)?.value;
  return typeof value === "string" ? value : null;
};

/** Rust's PickResult, checked; anything unexpected is a rejection. */
export function parsePick(raw: unknown): PickOutcome {
  const r = obj(raw);
  const status = r?.status;
  if (status === "cancelled" || status === "busy") return { status };
  if (status === "rejected" && typeof r?.code === "string") return { status, code: r.code };
  const fields = obj(obj(r?.card)?.fields);
  const handle = r?.handle;
  const payeeAddress = fieldValue(fields?.payeeAddress);
  const amount = fieldValue(fields?.amount);
  const token = fieldValue(fields?.token);
  const fiat = fieldValue(fields?.fiat);
  const chain = fieldValue(fields?.chain);
  const unit = token ?? fiat;
  const isFiat = (v: string | null): v is FiatCode | null => v === null || (FIATS as readonly string[]).includes(v);
  const isNetwork = (v: string | null): v is Network | null => v === null || (NETWORKS as readonly string[]).includes(v);
  const crops = obj(obj(r?.card)?.crops);
  const cropAddress = cropOf(crops?.address);
  const cropAmount = cropOf(crops?.amount);
  if (status !== "picked" || typeof handle !== "string" || !/^[0-9a-f]{64}$/.test(handle) || !payeeAddress || !amount || !unit || !isFiat(fiat) || !isNetwork(chain) || cropAddress === undefined || cropAmount === undefined) {
    return { status: "rejected", code: "doc.helper_failed" };
  }
  return {
    status,
    handle,
    card: {
      payeeAddress,
      payeeName: fieldValue(fields?.payeeName),
      amount,
      unit,
      network: chain,
      cannotPay: cannotPay({ network: chain, token, fiat }),
      crops: { address: cropAddress, amount: cropAmount },
      dueDate: fieldValue(fields?.dueDate),
      invoiceNo: fieldValue(fields?.invoiceNo),
    },
  };
}

/**
 * Opens the native dialog in Rust and runs the document checks (up to ~30 s). `onChecking` runs once a file was
 * chosen and its checks start (Rust's `documents:checking` event), never while the dialog is open. Not available in
 * the browser preview.
 */
export const pickDocument = (sessionId: string, onChecking: () => void = () => {}) => check("document_pick", sessionId, onChecking);

/** The file just dragged onto the window, checked for this chat exactly as a picked one ("cancelled" if none waits). */
export const takeDroppedDocument = (sessionId: string, onChecking: () => void = () => {}) => check("document_take_drop", sessionId, onChecking);

async function check(command: "document_pick" | "document_take_drop", sessionId: string, onChecking: () => void): Promise<PickOutcome> {
  if (!isTauri()) return { status: "rejected", code: "doc.unavailable" };
  const stop = await listen("documents:checking", () => onChecking());
  try {
    return parsePick(await native<unknown>(command, { sessionId }));
  } finally {
    stop();
  }
}

/**
 * Rust's drag and drop events: `onDrag(true)` while something is dragged over the window, `onDrop()` once a file was
 * dropped (its path stays in Rust). Returns the unsubscribe.
 */
export async function onDocumentDrop(onDrag: (over: boolean) => void, onDrop: () => void): Promise<() => void> {
  if (!isTauri()) return () => {};
  const stops = await Promise.all([listen<boolean>("documents:drag", (e) => onDrag(e.payload === true)), listen("documents:dropped", () => onDrop())]);
  return () => stops.forEach((stop) => stop());
}

/** Drops a picked document in Rust (the chip's remove button). */
export async function dismissPicked(handle: string): Promise<void> {
  if (isTauri()) await native("documents_dismiss", { handle });
}
