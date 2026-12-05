import type { SendStatus } from "@/lib/backend";

/**
 * A sent transaction's live status from one send.status check, for the screens that follow it:
 * "Waiting to be included in a block…", then "In block 12,205,179 · 1 of 3 confirmations".
 * Null when there is nothing to add yet (not found on the network so far).
 */
export function progressLine(s: SendStatus | null): string | null {
  if (!s) return null;
  if (s.outcome === "pending") return "Waiting to be included in a block…";
  if (s.outcome !== "included" || s.blockNumber === null) return null;
  let block = s.blockNumber;
  try {
    block = BigInt(s.blockNumber).toLocaleString("en-US");
  } catch {
    // shown as sent by the bridge
  }
  return `In block ${block} · ${s.confirmations} of ${s.required} confirmations`;
}

/** "1,200.5" / "0.1" / "" → number (0 when empty or invalid). */
export function parseAmount(text: string): number {
  const n = Number.parseFloat(text.replace(/,/g, ""));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** Keeps what the user types in an amount box to digits and one dot. */
export function cleanAmountInput(text: string): string {
  const cleaned = text.replace(/[^0-9.]/g, "");
  const [whole = "", ...rest] = cleaned.split(".");
  return rest.length ? `${whole}.${rest.join("")}` : whole;
}

/** Plain number for an input value (no separators), trimmed to `digits` decimals. */
export function toInputValue(n: number, digits = 6): string {
  return String(Number(n.toFixed(digits)));
}

export const isAddress = (text: string) => /^0x[0-9a-fA-F]{40}$/.test(text.trim());

export const nowStamp = () => {
  const d = new Date();
  return {
    date: d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" }),
    time: d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" }).toLowerCase(),
  };
};

export const notWired = (what: string) => console.info(`[ui-only] ${what} is not connected yet`);

/** "0.000000210009639" → "0.00000021": an estimate, rounded to `digits` significant digits. */
export function aboutAmount(text: string, digits = 3): string {
  const n = Number(text);
  if (!Number.isFinite(n) || n === 0) return text;
  if (n < 0.000001) return "< 0.000001"; // Sepolia fees can be tiny; more decimals don't help anyone
  return n.toLocaleString("en-US", { maximumSignificantDigits: digits });
}

/**
 * A maximum, rounded UP to `digits` significant digits, so what's shown is never less than what
 * may be spent: "0.000100210019278" → "0.0001003".
 */
export function maxAmount(text: string, digits = 4): string {
  const n = Number(text);
  if (!Number.isFinite(n) || n <= 0) return text;
  const scale = 10 ** (digits - 1 - Math.floor(Math.log10(n)));
  const up = Math.ceil(n * scale - 1e-9) / scale;
  return up.toLocaleString("en-US", { maximumSignificantDigits: digits });
}

/** Integer wei decimal string → trimmable ETH decimal string (0 on malformed input). */
export function formatWeiToEth(weiStr: string, decimals = 6): string {
  try {
    const wei = BigInt(weiStr);
    if (wei < 0n) return "0";
    const whole = wei / 1_000_000_000_000_000_000n;
    const frac = (wei % 1_000_000_000_000_000_000n).toString().padStart(18, "0").slice(0, decimals).replace(/0+$/, "");
    return frac ? `${whole}.${frac}` : `${whole}`;
  } catch {
    return "0";
  }
}
