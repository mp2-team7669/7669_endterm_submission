import { z } from "zod";

const hex = z.string().regex(/^0x[0-9a-fA-F]*$/, "expected 0x-prefixed hex");
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/, "expected an EVM address");

/**
 * A transaction the agent wants signed. Rust re-decodes `data` itself;
 * `summary` is only for display and is never trusted for policy checks.
 */
export const TxProposal = z.object({
  chainId: z.number().int().positive(),
  from: address,
  to: address,
  value: z.string().regex(/^\d+$/, "wei as a decimal string"),
  data: hex,
  summary: z.string(),
});
export type TxProposal = z.infer<typeof TxProposal>;

export const SignatureResult = z.object({
  signature: hex,
  txHash: hex.optional(),
});
export type SignatureResult = z.infer<typeof SignatureResult>;
