/** The verified token symbols, for messages. */
import { SEPOLIA, TOKEN_LISTS } from "../../../chain/config";
import swapConfig from "../../../swap/sepolia.json";

export const VERIFIED_SYMBOLS: readonly string[] = [
  ...new Set([...swapConfig.tokens.filter((t) => t.verified).map((t) => t.symbol), ...(TOKEN_LISTS[SEPOLIA] ?? []).map((t) => t.symbol)]),
];
