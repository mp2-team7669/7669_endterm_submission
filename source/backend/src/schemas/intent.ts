/**
 * IntentResult: what the intent layer (classifyIntent) returns for one user prompt.
 * The contract is fixed in CLAUDE.md; this zod schema checks every result before it leaves.
 */
import { z } from "zod";

/**
 * Taxonomy v1.1: 44 leaf intents in 9 parents (the previous classifier, heads.json), plus the 2 contact
 * intents of the v2 classifier (heads_v2.json, goal 261126-trial-pipeline) in parent I_contact.
 * Must match assets/config/taxonomy.json (tested).
 */
export const LEAF_INTENTS = [
  "check_balance", "view_token_holdings", "view_nfts", "view_portfolio", "view_tx_history", "check_tx_status", "get_wallet_address",
  "send_crypto", "swap_tokens", "transfer_nft", "manage_pending_tx",
  "create_schedule", "update_schedule", "pause_schedule", "resume_schedule", "cancel_schedule", "view_schedules", "set_reminder",
  "view_permissions", "set_spending_limit", "manage_allowed_destinations", "grant_token_approval", "revoke_permission", "manage_beneficiary",
  "get_price", "get_market_info", "get_crypto_news", "educational_query", "get_network_info", "check_security_risk", "financial_advice",
  "request_secret_exposure", "unauthorized_action", "unsupported_action", "harmful_request",
  "confirm", "deny_cancel", "modify_previous", "provide_clarification", "greeting_help", "rephrase_request",
  "app_help", "manage_app_settings",
  "out_of_scope",
  "create_contact", "view_contact",
  "create_payment_link",
] as const;
/** The v2 classifier's contact intents: the previous classifier never predicts them. */
export const V2_ONLY_INTENTS = ["create_contact", "view_contact"] as const;
/**
 * Intents no classifier predicts: only a planner op names them (`payment_link`, paymentLinks.ts). The
 * trained heads, their labels and the routing are unchanged; this is the audit label of the op.
 */
export const PLANNER_ONLY_INTENTS = ["create_payment_link"] as const;
export const PARENT_INTENTS = [
  "A_wallet", "B_transactions", "C_scheduled", "D_permissions", "E_information", "F_security", "G_dialogue", "H_app", "fallback",
  "I_contact",
] as const;

export const Leaf = z.enum(LEAF_INTENTS);
export type Leaf = z.infer<typeof Leaf>;
export const Parent = z.enum(PARENT_INTENTS);
export type Parent = z.infer<typeof Parent>;
export const Mode = z.enum(["read", "write", "info", "block", "control"]);
export type Mode = z.infer<typeof Mode>;

/** Worst first. A result's status is the worst of its tasks'. */
export const STATUS_PRECEDENCE = ["sensitive", "unknown", "unsupported", "ambiguous", "needs_info", "ok"] as const;
export const IntentStatus = z.enum(STATUS_PRECEDENCE);
export type IntentStatus = z.infer<typeof IntentStatus>;

export const Sequencing = z.enum(["single", "sequential", "independent", "conditional"]);
export type Sequencing = z.infer<typeof Sequencing>;

/** UTF-16 offsets into the raw prompt: raw.slice(start, end). */
const Span = z.tuple([z.number().int().nonnegative(), z.number().int().nonnegative()]).refine(([s, e]) => s <= e, "span start after end");

export const Slot = z.strictObject({
  value: z.string(),
  span: Span,
  /**
   * user / entity: from this message. session: filled from session memory (the app's
   * pipeline/harness/memory/resolve.ts); `span` is then the reference word ("him", "that address")
   * and `fromTurn` the earlier turn the value came from.
   */
  source: z.enum(["user", "entity", "session"]),
  fromTurn: z.number().int().nonnegative().optional(),
});
export type Slot = z.infer<typeof Slot>;

export const IntentTask = z.strictObject({
  order: z.number().int().positive(),
  intent: Leaf,
  parent: Parent,
  mode: Mode,
  confidence: z.number().min(0).max(1),
  status: IntentStatus,
  flags: z.array(z.string()),
  /** top 3, when ambiguous */
  alternatives: z.array(z.strictObject({ intent: Leaf, confidence: z.number().min(0).max(1) })).max(3),
  clarify: z.string().nullable(),
  slots: z.record(z.string(), Slot),
  missing: z.array(z.string()),
  span: Span,
});
export type IntentTask = z.infer<typeof IntentTask>;

export const IntentResult = z
  .strictObject({
    status: IntentStatus,
    multi_intent: z.boolean(),
    sequencing: Sequencing,
    tasks: z.array(IntentTask),
    /** names only, e.g. contains_secret, confusables, zero_width; never values */
    input_flags: z.array(z.string()),
    /** backbone | dataset version | export date */
    model_version: z.string(),
    /** A dropped label's probability before renormalising (config/dropped_intents.json): audit only, never a reply. */
    dropped: z.record(z.string(), z.number()).optional(),
  })
  .refine((r) => r.multi_intent === r.tasks.length > 1, "multi_intent must say whether there is more than one task")
  .refine((r) => r.tasks.every((t, i) => t.order === i + 1), "task order must be 1..n")
  .refine((r) => r.tasks.every((t) => STATUS_PRECEDENCE.indexOf(r.status) <= STATUS_PRECEDENCE.indexOf(t.status)), "status must be the worst task status");
export type IntentResult = z.infer<typeof IntentResult>;

/** The worse of two statuses. */
export function worstStatus(a: IntentStatus, b: IntentStatus): IntentStatus {
  return STATUS_PRECEDENCE.indexOf(a) <= STATUS_PRECEDENCE.indexOf(b) ? a : b;
}
