// Placeholder data for the UI-only Buy / Swap / Send / Receive flows (values from the Figma prototype).

/** A Send recipient: a saved contact (features/contacts) or a pasted address. */
export interface Contact {
  handle: string;
  name: string;
  address: string;
  /** Looked up as this ENS name: a single send's review then checks the name, not the address. */
  ens?: string;
}

export interface GasOption {
  id: "low" | "market" | "fast";
  label: string;
  eta: string;
  usd: number;
  eth: number;
}

/** The default ("Market") gas option. */
export const marketGas: GasOption = { id: "market", label: "Market", eta: "About 30 sec", usd: 0.42, eth: 0.000122 };

/** Figma "Choose your gas fee". */
export const gasOptions: GasOption[] = [
  { id: "low", label: "Low", eta: "About 3 min", usd: 0.31, eth: 0.00009 },
  marketGas,
  { id: "fast", label: "Fast", eta: "About 15 sec", usd: 0.58, eth: 0.000169 },
];

/** Swap quote numbers shown in the prototype. */
export const SWAP_PRICE_IMPACT_PCT = 0.02;
export const SWAP_SLIPPAGE_PCT = 0.1;
/** Mock card-provider fee on Buy. */
export const BUY_FEE_PCT = 1.5;
