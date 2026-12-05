/**
 * Scheduled payments are signed by the wallet core (Rust): frontend/src-tauri/src/signing/
 * schedule_check.rs, with each schedule's sealed key (secrets/schedule_key.rs), after checking the
 * payment against the schedule's terms. Node only prepares them (execute.ts prepareScheduledTransfer)
 * and broadcasts the saved bytes. The OWS token + policy that used to sign them here is gone.
 *
 * What stays here: manual sends must never carry a scheduled payment's credentials (an old OWS API
 * token, or fields that only belonged to delegated signing). send.prepare refuses them, with a
 * security notification.
 */
export const SEPOLIA_CAIP2 = "eip155:11155111";
export const SEPOLIA_NUMERIC = 11155111;

export class SigningModeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SigningModeError";
  }
}

export function isDelegatedToken(value: unknown): boolean {
  return typeof value === "string" && value.startsWith("ows_key_");
}

/** Field names that only belong to delegated signing; a manual request carrying one is refused.
 * Note: `token` is a legitimate asset symbol/address on `send.prepare` (e.g. "USDC"); delegated
 * OWS tokens passed under `token` are still caught below by `isDelegatedToken`. */
const DELEGATED_FIELDS = ["owsToken", "ows_token", "authToken", "apiKey", "api_key", "keyFile", "key_file", "walletFile", "policyFile", "credential", "credentials", "delegated", "signingMode"];

/** Throws if a manual (owner-mode) request carries anything that looks like a delegated credential. */
export function assertNoDelegatedFields(params: Record<string, unknown>): void {
  for (const key of DELEGATED_FIELDS) {
    if (key in params) throw new SigningModeError(`Manual sends are signed with the wallet PIN only; '${key}' is not accepted.`);
  }
  for (const value of Object.values(params)) {
    if (isDelegatedToken(value)) throw new SigningModeError("An OWS API token cannot be used for a manual send.");
  }
}
