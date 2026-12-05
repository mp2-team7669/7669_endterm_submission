// @pipeline documents
/**
 * Which invoices PAWS can pay, and what it says about the others (goal 261201-doc-networks). Every invoice is read and
 * checked the same; one on another network or in another currency is kept and shown, with this reason, and never paid.
 * Browser-safe: the harness (`checks.ts`) and the chat's document card use the same rule and words. Rust has the twin
 * (`paws_doclaunch::payable`) and refuses to prepare, sign or schedule such a payment whatever the webview relays.
 */

/** Networks the document reader names (`paws_doclaunch::Chain`), with how the user sees them. */
export const NETWORK_NAMES = {
  sepolia: "Sepolia",
  ethereum: "Ethereum mainnet",
  holesky: "Holesky",
  polygon: "Polygon",
  arbitrum: "Arbitrum",
  optimism: "Optimism",
  base: "Base",
  bnb: "BNB Chain",
  avalanche: "Avalanche",
  bitcoin: "Bitcoin",
  solana: "Solana",
  tron: "Tron",
  other: "a network PAWS doesn't recognise",
} as const;
export type Network = keyof typeof NETWORK_NAMES;
export const NETWORKS = Object.keys(NETWORK_NAMES) as [Network, ...Network[]];

/** Fiat currencies the reader names (`paws_doclaunch::Fiat`); only USD is paid (converted to ETH). */
export const FIATS = ["USD", "EUR", "GBP", "INR", "JPY", "CAD", "AUD", "CHF", "SGD", "AED"] as const;
export type FiatCode = (typeof FIATS)[number];

export interface PayableFields {
  network: Network | null;
  token: string | null;
  fiat: FiatCode | null;
}

export const TOKEN_INVOICE =
  "This invoice asks for a token other than ETH. Chat can only send ETH for now; use the Send screen to pay it.";

/**
 * Why PAWS can't pay this invoice, in one fixed sentence written by code, or null when it can (Sepolia or no network
 * stated, in ETH or USD). A token invoice on Sepolia keeps its own reply (the Send screen can pay it).
 */
export function cannotPay(f: PayableFields): string | null {
  const elsewhere = f.network !== null && f.network !== "sepolia";
  const unit = f.fiat ?? f.token ?? "";
  const otherUnit = f.fiat ? f.fiat !== "USD" : unit !== "ETH";
  if (!elsewhere && !otherUnit) return null;
  if (!elsewhere && f.token) return TOKEN_INVOICE;
  const parts = [elsewhere && `on ${NETWORK_NAMES[f.network!]}`, otherUnit && `in ${unit}`].filter(Boolean);
  return `This invoice is ${parts.join(" and ")}. PAWS can only pay ETH on the Sepolia testnet, so it can't pay this invoice.`;
}
