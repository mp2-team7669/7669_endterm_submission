/**
 * Wallet-signed approvals: the user's wallet signs exactly what was approved, so a stored copy that
 * was changed afterwards (by malware, a bad sync, or someone with access to the files) is refused.
 *
 *   - Transfer policy: the user's limits. Checked before anything is signed; the signer must be an
 *     account of the wallet that is sending.
 *
 * The Rust scheduler checks each payment against its approved terms using a sealed account key
 * stored in the encrypted database (see backend/README.md).
 *
 * The signed text is human-readable (EIP-191 personal_sign) and built from fixed fields in a fixed
 * order, so the same approval always produces the same text.
 */
import { getAddress, isAddress, recoverMessageAddress, type Hex } from "viem";
import { z } from "zod";

export const Approval = z.object({
  signer: z.string().refine((a) => isAddress(a), "signer must be an address"),
  signature: z.string().regex(/^0x[0-9a-fA-F]{130}$/, "signature must be 65 bytes of hex"),
});
export type Approval = z.infer<typeof Approval>;

export interface PolicyFields {
  allowedChainIds: number[];
  maxValueEth: string;
  allowContractCalls: boolean;
  maxLlmRetries: number;
}

export function policyApprovalMessage(p: PolicyFields): string {
  return [
    "PAWS transfer policy v1",
    `allowed chains: ${[...p.allowedChainIds].sort((a, b) => a - b).join(",")}`,
    `max per transfer: ${p.maxValueEth} ETH`,
    `contract calls: ${p.allowContractCalls ? "allowed" : "not allowed"}`,
    `max LLM retries: ${p.maxLlmRetries}`,
  ].join("\n");
}

/** Returns the checksummed signer if `signature` over `message` recovers to one of `allowed`, else null. */
export async function verifiedSigner(message: string, approval: Approval | undefined, allowed: readonly string[]): Promise<string | null> {
  if (!approval) return null;
  const parsed = Approval.safeParse(approval);
  if (!parsed.success) return null;
  let recovered: string;
  try {
    recovered = getAddress(await recoverMessageAddress({ message, signature: parsed.data.signature as Hex }));
  } catch {
    return null;
  }
  if (recovered !== getAddress(parsed.data.signer)) return null;
  return allowed.some((a) => getAddress(a) === recovered) ? recovered : null;
}

/** What a stored approval currently says, for display: signed by whom, or why not valid. */
export async function approvalStatus(message: string, approval: Approval | undefined): Promise<string> {
  if (!approval) return "unsigned";
  const signer = await verifiedSigner(message, approval, [approval.signer]).catch(() => null);
  return signer ? `signed by ${signer}` : "INVALID: changed after signing, or a bad signature";
}
