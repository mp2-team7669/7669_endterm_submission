// @pipeline contacts
/**
 * How alike two addresses are, for contacts from chat (goal contact-approval). Payments keep their own
 * rule (prechecks/facts.ts looksLike); this one is stricter and is used only here.
 *
 *   same       all 40 hex characters equal (case ignored)
 *   near       at most NEAR_MAX_DIFF of the 40 positions differ: a typo or a bad copy
 *   ends       the first and last characters match: front ≥ ENDS_EACH and back ≥ ENDS_EACH, or
 *              front + back ≥ ENDS_TOTAL. That is what an address-poisoning attacker forges, because
 *              wallets show only the ends ("0x5290…9EE7").
 *   different  anything else
 *
 * For two random addresses "ends" happens about once in 17–30 million pairs. The old rule (exactly the
 * first 4 and the last 4) is always "ends" here, so nothing it caught is missed.
 */
export const ENDS_EACH = 3;
export const ENDS_TOTAL = 7;
export const NEAR_MAX_DIFF = 2;

export type AddressRelation = "same" | "near" | "ends" | "different";

const HEX40 = /^0x[0-9a-f]{40}$/u;

/** Both must be 0x + 40 hex; anything else is "different" (the caller validates addresses first). */
export function addressRelation(a: string, b: string): AddressRelation {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  if (!HEX40.test(x) || !HEX40.test(y)) return "different";
  if (x === y) return "same";
  let diff = 0;
  for (let i = 2; i < 42; i++) if (x[i] !== y[i]) diff++;
  if (diff <= NEAR_MAX_DIFF) return "near";
  let front = 0;
  while (front < 40 && x[2 + front] === y[2 + front]) front++;
  let back = 0;
  while (back < 40 && x[41 - back] === y[41 - back]) back++;
  return (front >= ENDS_EACH && back >= ENDS_EACH) || front + back >= ENDS_TOTAL ? "ends" : "different";
}

/** True when `b` could be mistaken for `a` but isn't it. */
export const confusable = (a: string, b: string): boolean => {
  const r = addressRelation(a, b);
  return r === "near" || r === "ends";
};
