/**
 * Ref-only tool arguments and the repair reasons the model gets when an argument is wrong
 * (docs/tasks/harness-pipeline.md §4 step 6, "Repair retries").
 *
 * The reason builders fill templates only with OUR field paths, tool names and slot names, never
 * with what the model wrote. WP4's repair.ts reuses literalValueReason / unknownRefReason /
 * toolArgsReason for the LITERAL_VALUE, UNKNOWN_REF and TOOL_ARGS codes.
 */
import { z } from "zod";
import { SLOT_REF } from "../../schemas/harness";
import type { EntityVault } from "../../pipeline/harness/entities";

const MAX_REASON = 200;

function cap(text: string): string {
  return text.length > MAX_REASON ? `${text.slice(0, MAX_REASON - 1)}…` : text;
}

/** "{{slot.amount}}, {{slot.token}}" or "none". */
export function availableSlots(slots: readonly string[]): string {
  return slots.length ? slots.map((s) => `{{slot.${s}}}`).join(", ") : "none";
}

/** LITERAL_VALUE */
export function literalValueReason(path: string, slots: readonly string[]): string {
  return cap(`\`${path}\` must be a slot reference like \`{{slot.<name>}}\`, not a literal value. Available: ${availableSlots(slots)}.`);
}

/** UNKNOWN_REF */
export function unknownRefReason(path: string, slots: readonly string[]): string {
  return cap(`\`${path}\` refers to a slot that doesn't exist. Available: ${availableSlots(slots)}.`);
}

/** TOOL_ARGS */
export function toolArgsReason(tool: string, path: string, expected: string): string {
  return cap(`Arguments for \`${tool}\` are invalid at \`${path}\`: expected ${expected}.`);
}

export interface RefArgOptions {
  tool: string;
  field: string;
  /** Slot names this field may refer to, e.g. ["amount"]. */
  slots: readonly string[];
  /** Fixed values also accepted as they are (compared case-insensitively), e.g. verified token symbols, "latest". */
  literals?: ReadonlySet<string>;
}

/**
 * A string argument that must be `{{slot.<name>}}` for one of `slots` of the CURRENT request (the
 * vault decides, at call time), or one of the fixed `literals`. Anything else is INVALID_ARGS with
 * the LITERAL_VALUE / UNKNOWN_REF / TOOL_ARGS reason.
 */
export function refArg(vault: EntityVault, o: RefArgOptions) {
  const expected = [...o.slots.map((s) => `{{slot.${s}}}`), ...(o.literals?.size ? ["a listed value"] : [])].join(" or ");
  return z
    .string()
    .min(1)
    .max(64)
    .describe(
      `${o.slots.map((s) => `{{slot.${s}}}`).join(" or ")}${o.literals?.size ? ` or one of: ${[...o.literals].join(", ")}` : ""}. Never a literal address or amount.`,
    )
    .superRefine((value, ctx) => {
      if (o.literals?.has(value.trim().toUpperCase()) || o.literals?.has(value.trim().toLowerCase())) return;
      const m = SLOT_REF.exec(value);
      const current = vault.slotNames();
      if (!m) {
        ctx.addIssue({ code: "custom", message: literalValueReason(o.field, current) });
      } else if (vault.resolve(value) === null) {
        ctx.addIssue({ code: "custom", message: unknownRefReason(o.field, current) });
      } else if (!o.slots.includes(m[1]!)) {
        ctx.addIssue({ code: "custom", message: toolArgsReason(o.tool, o.field, expected) });
      }
    });
}
