// @pipeline near-ai
/**
 * Step 9 of the attestation check: the reviewed measurements of NEAR's gateway and model VMs
 * (docs/decisions/attestation-pins.md). Pure, no I/O. Every value comes from the DCAP-verified quote or from the
 * boot section of the event log that replays to its RTMR3, never from the report's unauthenticated `info` fields.
 *
 * Pinned per role: MRTD and RTMR0-2 (firmware, VM shape, kernel, initrd, command line: the dstack OS), the
 * os-image-hash, app-id, the KMS identity (mr-kms, key-provider) and a compose template hash (the verified
 * app_compose with the reviewed per-host values replaced by their names).
 *
 * Not proven, TODO(security): the model workload (compose-manager deploys it at runtime and can be swapped), runtime
 * config (allowed_envs values), the gateway's side containers, and that NEAR's KMS serves only NEAR's machines (its
 * app policy allows any device). dstack's OS measurements are pinned as observed, not recomputed (dstack-mr).
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import type { AttestationPins, RolePins } from "./pinSchema";

export type Role = "gateway" | "model";

export class PinFailure extends Error {}
const fail = (why: string): never => {
  throw new PinFailure(why);
};

/** dstack's boot events in RTMR3, in order; each exactly once, and none of them again after `system-ready`. */
const BOOT_EVENTS = ["system-preparing", "app-id", "compose-hash", "instance-id", "boot-mr-done", "mr-kms", "os-image-hash", "key-provider", "storage-fs", "system-ready"] as const;
type BootEvent = (typeof BOOT_EVENTS)[number];
const isBootEvent = (name: string): name is BootEvent => (BOOT_EVENTS as readonly string[]).includes(name);

const EventLog = z.array(z.looseObject({ imr: z.number(), event: z.string().default(""), event_payload: z.string().default("") }));
/** A record, not a looseObject: it keeps NEAR's key order, which the template hash covers. */
const AppCompose = z.record(z.string(), z.unknown());

/** The boot section of a decoded RTMR3 event log (already replayed against the quote): a lookup of payload hex by name. */
export function bootEvents(events: unknown): (name: BootEvent) => string {
  const log = EventLog.safeParse(events);
  if (!log.success) return fail("the event log is missing or malformed");
  const imr3 = log.data.filter((e) => e.imr === 3);
  const boot = imr3.slice(0, BOOT_EVENTS.length);
  if (boot.length !== BOOT_EVENTS.length || boot.some((e, i) => e.event !== BOOT_EVENTS[i])) fail("the event log's boot section is not dstack's");
  if (imr3.slice(BOOT_EVENTS.length).some((e) => isBootEvent(e.event))) fail("a boot event appears again after system-ready");
  return (name) => boot[BOOT_EVENTS.indexOf(name)]?.event_payload.toLowerCase() ?? "";
}

/**
 * SHA-256 (hex) of the verified app_compose with the role's per-host values replaced by their names. Each variable
 * must appear exactly once, on its own `- NAME=value` line, with a value matching its rule in full. `composeName`
 * is separate because `name` is a field of app_compose, not a line of its compose file.
 */
export function composeTemplateHash(appCompose: string, rules: Pick<RolePins, "composeVariables" | "composeName">): string {
  let json: unknown;
  try {
    json = JSON.parse(appCompose);
  } catch {
    return fail("app_compose is not JSON");
  }
  const ac = AppCompose.safeParse(json);
  const file = ac.success ? ac.data.docker_compose_file : undefined;
  if (!ac.success || typeof file !== "string") return fail("app_compose has no compose file");
  let compose = file;
  for (const [name, rule] of Object.entries(rules.composeVariables)) {
    const line = new RegExp(`^([ \\t]*- ${name}=)(.*)$`, "gm");
    const found = [...compose.matchAll(line)];
    if (found.length !== 1) fail(`the compose sets ${name} ${found.length} times`);
    if (!new RegExp(`^(?:${rule})$`).test(found[0]?.[2] ?? "")) fail(`the compose's ${name} is not an accepted value`);
    compose = compose.replace(line, `$1<${name}>`);
  }
  const out: Record<string, unknown> = { ...ac.data, docker_compose_file: compose };
  if (rules.composeName !== undefined) {
    if (typeof ac.data.name !== "string" || !new RegExp(`^(?:${rules.composeName})$`).test(ac.data.name)) fail("the compose's name is not an accepted value");
    out.name = "<name>";
  }
  return createHash("sha256").update(JSON.stringify(out), "utf8").digest("hex");
}

/** The pinned fields, in the order they are checked and shown. */
export const FIELDS = ["MRTD", "RTMR0", "RTMR1", "RTMR2", "OS image", "app-id", "KMS (mr-kms)", "KMS (key-provider)", "compose"] as const;
export type Field = (typeof FIELDS)[number];

/** What one quote shows, per pinned field. Throws PinFailure when the boot events or the compose can't be read. */
export function observePins(
  role: Role,
  td: { mrTd: Uint8Array; rtmr0: Uint8Array; rtmr1: Uint8Array; rtmr2: Uint8Array },
  events: unknown,
  appCompose: string,
  rules: Pick<RolePins, "composeVariables" | "composeName">,
): Record<Field, string> {
  const ev = bootEvents(events);
  if (ev("compose-hash") !== createHash("sha256").update(appCompose, "utf8").digest("hex")) fail(`the ${role}'s compose-hash event does not match app_compose`);
  const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
  return {
    MRTD: hex(td.mrTd),
    RTMR0: hex(td.rtmr0),
    RTMR1: hex(td.rtmr1),
    RTMR2: hex(td.rtmr2),
    "OS image": ev("os-image-hash"),
    "app-id": ev("app-id"),
    "KMS (mr-kms)": ev("mr-kms"),
    "KMS (key-provider)": ev("key-provider"),
    compose: softComposeHash(appCompose, rules),
  };
}

/** The accepted values for each field. */
export function acceptedPins(role: Role, pins: AttestationPins): Record<Field, readonly string[]> {
  const p = pins[role];
  return {
    MRTD: p.mrtd,
    RTMR0: p.rtmr0,
    RTMR1: p.rtmr1,
    RTMR2: p.rtmr2,
    "OS image": p.osImageHash,
    "app-id": p.appId,
    "KMS (mr-kms)": pins.kms.mrKms,
    "KMS (key-provider)": pins.kms.keyProvider,
    compose: p.composeTemplate,
  };
}

/** The compose template hash, or why it can't be read: NEAR's releases change the compose often, so it is a soft pin. */
function softComposeHash(appCompose: string, rules: Pick<RolePins, "composeVariables" | "composeName">): string {
  try {
    return composeTemplateHash(appCompose, rules);
  } catch (e) {
    if (e instanceof PinFailure) return `unreadable: ${e.message}`;
    throw e;
  }
}

/**
 * Throws PinFailure naming the role and the first hard field that isn't pinned (never the values). The compose is a
 * soft pin (NEAR ships new composes often): a mismatch returns a warning instead of failing. The compose-hash event's
 * binding to app_compose stays hard (observePins).
 */
export function checkPins(role: Role, td: Parameters<typeof observePins>[1], events: unknown, appCompose: string, pins: AttestationPins): string | undefined {
  const seen = observePins(role, td, events, appCompose, pins[role]);
  const accepted = acceptedPins(role, pins);
  for (const field of FIELDS) if (field !== "compose" && !accepted[field].includes(seen[field])) fail(`the ${role}'s ${field} is not pinned`);
  return accepted.compose.includes(seen.compose) ? undefined : `the ${role}'s compose is not pinned (soft check, continuing)`;
}
