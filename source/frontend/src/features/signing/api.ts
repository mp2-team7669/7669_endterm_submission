/**
 * Signings page: sign a text or a document with the selected account (Rust `message.sign`,
 * EIP-191 personal_sign). Off-chain: nothing is sent and no funds move.
 *
 * A document stays in the webview: Rust receives its name, size and SHA-256 and builds the text
 * that is signed. The user keeps the original file
 * unchanged and gets a .sig.txt next to it with the signature and the exact signed text.
 */
import { call } from "@/lib/backend";
import { walletApi } from "@/features/wallet";

export type SignRequest = { kind: "text"; text: string } | { kind: "document"; name: string; size: number; sha256: string };

export interface Signed {
  /** The exact text that was signed. */
  message: string;
  signature: string;
  signer: string;
}

/** Hashing reads the whole file into memory. */
export const MAX_FILE_BYTES = 100 * 1024 * 1024;

export async function sha256Hex(file: Blob): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** The wallet core checks the PIN and signs this request in one operation. */
export async function signWithPin(walletId: string, pin: string, address: string, request: SignRequest): Promise<Signed> {
  try {
    return await call<Signed>("message.sign", { wallet: walletId, pin, address, request });
  } catch (e) {
    const msg = walletApi.errorMessage(e);
    throw new Error(/wrong pin/i.test(msg) ? "That PIN didn't work. Try again." : msg);
  }
}

/** The .sig.txt saved next to the original: only the signature and what was signed. */
export function signatureFileText(signed: Signed, originalName: string, signedAt: Date): string {
  return [
    "PAWS signature",
    `This file holds only the signature, not the signed file. Keep it with "${originalName}".`,
    "",
    `signed by: ${signed.signer}`,
    "method:    Ethereum signed message (EIP-191 personal_sign)",
    `signed at: ${signedAt.toISOString()} (not part of the signature)`,
    `signature: ${signed.signature}`,
    "",
    "Signed text (exactly, between the lines):",
    "-----",
    signed.message,
    "-----",
    "",
  ].join("\n");
}
