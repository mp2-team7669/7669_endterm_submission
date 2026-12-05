// @pipeline clarify
/**
 * Slot filling for planned tasks. Only tasks the classifier is reasonably sure about get slots:
 * sensitive, unknown and unsupported tasks get none (nothing from them is echoed back).
 * Missing or conflicting slots turn an `ok` task into `needs_info`; a higher status
 * (ambiguous and up) is kept, by the precedence sensitive > unknown > unsupported > ambiguous > needs_info > ok.
 */
import type { ModelStatus } from "../intent/decision";
import type { PlannedTask } from "../intent/splitter";
import { fillSlots, type SlotFill } from "./fill";
import { PieceView } from "./view";

export { fillSlots, SLOT_INTENTS, type SlotConflict, type SlotFill, type SlotValue } from "./fill";
export { PieceView } from "./view";

export type TaskStatus = ModelStatus | "needs_info";

const NO_SLOTS = new Set<ModelStatus>(["sensitive", "unknown", "unsupported"]);

export interface TaskSlots extends SlotFill {
  status: TaskStatus;
}

/** Slots for one planned task of `text` (the prompt the plan was made from). */
export function slotsForTask(task: PlannedTask, text: string): TaskSlots {
  const { intent, status } = task.classification.decision;
  if (NO_SLOTS.has(status)) return { slots: {}, missing: [], conflicts: [], flags: [], clarify: null, status };
  const fill = fillSlots(intent, new PieceView(text, task.span, task.normalised.entities));
  const needsInfo = fill.missing.length > 0 || fill.conflicts.length > 0;
  return { ...fill, status: status === "ok" && needsInfo ? "needs_info" : status };
}
