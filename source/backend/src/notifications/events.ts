/**
 * Notification events produced by the Node backend.
 *
 * The backend never stores notifications: it attaches validated events to its bridge replies
 * (`events`), and the Rust notification manager validates them again against the same catalogue
 * (catalogue.json), renders and stores them. Node may only produce the event types the catalogue
 * marks "node" or "both"; transaction success is never one of them.
 *
 * Event ids are stable, so a repeated decision cannot create a second record.
 */
import { randomUUID } from "node:crypto";
import catalogueJson from "./catalogue.json";
import { Catalogue, NotificationEventInput } from "../schemas/notifications";

export const CATALOGUE: Catalogue = Catalogue.parse(catalogueJson);

/**
 * Same rules as the Rust manager: invisible formatting characters (zero-width, bidi overrides)
 * are dropped, control characters and whitespace collapse to one space, length is capped.
 */
export function sanitizeText(text: string, max: number): string {
  const cleaned = text
    .replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, "")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\s]+/g, " ")
    .trim();
  return [...cleaned].slice(0, max).join("").trim();
}

function hasSecret(value: unknown): boolean {
  return typeof value === "string" && value.toLowerCase().includes("ows_key_");
}

/** Validates an event against the catalogue (type, producer, params, variant) and the schema. */
export function createEvent(input: NotificationEventInput): NotificationEventInput {
  const spec = CATALOGUE.events[input.type];
  if (!spec) throw new Error(`Unknown notification type '${input.type}'.`);
  if (spec.producer === "rust") throw new Error(`'${input.type}' is produced by native code only.`);
  const params = Object.fromEntries(Object.entries(input.params ?? {}).map(([k, v]) => [k, sanitizeText(v, 64)]));
  const expected = new Set(spec.params ?? []);
  if (Object.keys(params).some((k) => !expected.has(k)) || [...expected].some((k) => !params[k])) {
    throw new Error(`'${input.type}' needs exactly the parameters: ${[...expected].join(", ") || "none"}.`);
  }
  if (input.variant && !spec.variants?.[input.variant]) throw new Error(`Unknown variant '${input.variant}'.`);
  const values = [...Object.values(params), ...Object.values(input.metadata ?? {})];
  if (values.some(hasSecret)) throw new Error("Notifications may not carry secrets.");
  return NotificationEventInput.parse({ ...input, ...(input.params ? { params } : {}) });
}

/** Repeated attempts within the same minute count as one event. */
export function minuteBucket(now: number = Date.now()): number {
  return Math.floor(now / 60_000);
}

/** "Insufficient balance" for a send (per account and minute) or a swap (per prepared swap). */
export function insufficientBalanceEvent(kind: "transaction" | "swap", opts: { chainId: string; from: string; ref: string }): NotificationEventInput {
  return createEvent({
    type: kind === "transaction" ? "transaction.insufficient_balance" : "swap.insufficient_balance",
    eventId: `insufficient:${kind}:${opts.chainId}:${opts.from.toLowerCase()}:${opts.ref}`,
    networkId: opts.chainId,
    walletAddress: opts.from,
  });
}

export type PolicyStage = "prompt_guard_input" | "prompt_guard_tool_output" | "alignment";

/** A security check really BLOCKED something (one event per decision). */
export function policyViolationEvent(stage: PolicyStage, decisionId: string = randomUUID()): NotificationEventInput {
  return createEvent({ type: "security.policy_violation", eventId: `security:${stage}:${decisionId}`, variant: stage });
}

/** A manual send carried scheduled-payment (delegated) credentials and was refused. */
export function delegatedCredentialsRefusedEvent(now: number = Date.now()): NotificationEventInput {
  return createEvent({
    type: "security.unauthorized_access",
    eventId: `security:delegated_credentials:${minuteBucket(now)}`,
    variant: "delegated_credentials",
  });
}
