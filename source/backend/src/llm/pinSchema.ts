// @pipeline near-ai
/**
 * The schema of attestation.pins in paws.security.json (checked by llm/pins.ts; reviewed values and how to update them:
 * docs/decisions/attestation-pins.md). Zod only, no Node APIs: security/switches.ts imports it, and the agent worker
 * bundles that.
 */
import { z } from "zod";

const Hex = (bytes: number) => z.string().regex(new RegExp(`^[0-9a-f]{${bytes * 2}}$`), `${bytes}-byte lower-case hex`);
const List = (bytes: number) => z.array(Hex(bytes)).min(1);
/** A regular expression the value must match in full (anchored where it is used, not in the config). */
const Rule = z.string().min(1).refine((r) => {
  try {
    new RegExp(r);
    return true;
  } catch {
    return false;
  }
}, "not a valid regular expression");
/** A compose variable name and its rule. */
const Rules = z.record(z.string().regex(/^[A-Z_][A-Z0-9_]*$/), Rule);

const RolePinsSchema = z.strictObject({
  mrtd: List(48),
  rtmr0: List(48),
  rtmr1: List(48),
  rtmr2: List(48),
  osImageHash: List(32),
  appId: List(20),
  composeTemplate: List(32),
  /** Per-host compose lines `- NAME=value` replaced by `<NAME>` before hashing, when the value matches. */
  composeVariables: Rules.default({}),
  /** A rule for app_compose's `name`, replaced by `<name>` when it matches; absent = the name is part of the hash. */
  composeName: Rule.optional(),
});
/**
 * The GPUs' reviewed values (llm/gpu.ts), read from each GPU's SPDM measurement report: accepted architectures, the
 * driver and vBIOS versions, and each measurement block (index -> accepted values, hex). Reviewed against NVIDIA's
 * reference values (RIMs) for those versions.
 */
const GpuPinsSchema = z.strictObject({
  arch: z.array(z.string().regex(/^[A-Z]+$/)).min(1),
  driverVersion: z.array(z.string().regex(/^[0-9.]+$/)).min(1),
  vbiosVersion: z.array(z.string().regex(/^[0-9a-f]{2}(?:\.[0-9a-f]{2})+$/)).min(1),
  measurements: z.record(z.string().regex(/^[1-9][0-9]*$/), z.array(z.string().regex(/^(?:[0-9a-f]{2})+$/)).min(1)),
});
export const AttestationPins = z.strictObject({
  /** NEAR's KMS: the mr-kms event (32 bytes) and the key-provider event payload (hex of its JSON). */
  kms: z.strictObject({ mrKms: List(32), keyProvider: z.array(z.string().regex(/^(?:[0-9a-f]{2})+$/)).min(1) }),
  gateway: RolePinsSchema,
  model: RolePinsSchema,
  gpu: GpuPinsSchema,
});
export type GpuPins = z.infer<typeof GpuPinsSchema>;
export type AttestationPins = z.infer<typeof AttestationPins>;
export type RolePins = z.infer<typeof RolePinsSchema>;
