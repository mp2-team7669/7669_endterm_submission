import type { AppPrefEvent } from "@paws/core/pipeline/harness/app";

/**
 * The line to show on its own for a preference event that arrived after its reply: a setting saved
 * late ("Saved: amounts in INR…"), or the safety-setting / contact lines of a message whose background
 * job finished late (`notice`). Null for everything else. PLACEHOLDER(pref-cards): questions aren't shown.
 */
export function lateNote(e: AppPrefEvent): string | null {
  if (e.type === "notice") return e.note;
  return e.type === "saved" && !e.inReply && e.note ? e.note : null;
}
