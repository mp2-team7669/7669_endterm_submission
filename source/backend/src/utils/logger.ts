/**
 * Logger that masks addresses and drops anything that looks secret.
 * Use this everywhere in the backend instead of console.*.
 */

import { scrubSecrets } from "../pipeline/intent/secrets";

const SECRET_KEYS = /mnemonic|seed|phrase|private|secret|passphrase|password|apikey|api_key|token/i;
/** A PIN by its key name: `pin`, `walletPin`, `pin_code`, `newPIN` (not `spinner` or `pinned`). */
const PIN_KEY = /(?:^|[_\-.])pin(?:[_\-]?code)?$|^pin(?:[_\-]|code$)|[a-z]PIN$|[a-z]Pin(?:Code)?$/i;
const EVM_ADDRESS = /0x[0-9a-fA-F]{40}\b/g;
const LONG_HEX = /0x[0-9a-fA-F]{64,}\b/g; // private keys, signatures
// Gift links carry a key (or a sealed one): paws://gift/v1/<chain>.k.<key> or <chain>.c.<salt>.<sealed> (and legacy #)
const GIFT_LINK = /(?:paws:\/\/gift\/v1)?[/#]?\d+\.[kc]\.[A-Za-z0-9_\-.]{20,}/g;

export function maskAddress(addr: string): string {
  return `${addr.slice(0, 6)}…${addr.slice(-4)}`;
}

export function redact(value: unknown, depth = 0): unknown {
  if (depth > 6) return "[depth]";
  if (typeof value === "string") {
    // Recovery phrases, 64-hex keys, extended keys and keystores: the intent layer's own detector (audit L-6).
    const scrubbed = scrubSecrets(value).text.replace(/<SECRET>/g, "[redacted-secret]");
    return scrubbed
      .replace(GIFT_LINK, "[redacted-gift-link]")
      .replace(LONG_HEX, "[redacted-hex]")
      .replace(EVM_ADDRESS, maskAddress);
  }
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SECRET_KEYS.test(k) || PIN_KEY.test(k) ? "[redacted]" : redact(v, depth + 1);
    }
    return out;
  }
  return value;
}

type Level = "debug" | "info" | "warn" | "error";

function log(level: Level, msg: string, data?: unknown) {
  const args = data === undefined ? [redact(msg)] : [redact(msg), redact(data)];
  console[level](...args);
}

export const logger = {
  debug: (msg: string, data?: unknown) => log("debug", msg, data),
  info: (msg: string, data?: unknown) => log("info", msg, data),
  warn: (msg: string, data?: unknown) => log("warn", msg, data),
  error: (msg: string, data?: unknown) => log("error", msg, data),
};
