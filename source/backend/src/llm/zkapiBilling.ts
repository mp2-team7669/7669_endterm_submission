// @pipeline zkapi-payment
/**
 * ZKRoutstr protocol v1 §6, as the client can know it: the price terms come from the signed offer (checked against
 * ZKRoutstr-API/protocol/pins.json), amounts are gwei. Pure, no I/O.
 *
 * The client sees a request's HTTP status and, on a 200, the usage the provider reported. It does not see whether
 * the body was released or which error frames the node treats as refusals, so a request without usage counts is
 * known only within [0, its worst case] (an error or a lost reply), except a 200 without counts, which the node
 * charges at its worst case. The connection's charge is then a range too; it is exact when every request is.
 */

export interface Terms {
  gweiPer1kIn: number;
  gweiPer1kOut: number;
  sessionFeeGwei: number;
  /** The signed offer's `reserve_margin_tokens`. */
  reserveMarginTokens: number;
  /** The signed offer's `zkapi.prompt_margin_tokens`. */
  promptMarginTokens: number;
}

export interface RequestShape {
  /** The model's signed context length (offer `context_lengths`). */
  contextLength: number;
  maxTokens: number;
  /** The request body's length in bytes, as sent. */
  bodyLen: number;
}

/** What the client saw of one request. */
export type Seen =
  | { status: 200; usage: { promptTokens: number; completionTokens: number } | null }
  | { status: number; usage?: undefined }
  | { status: null };

/** The most one request can cost, without the fee (§6). */
export function requestWorst(t: Terms, r: RequestShape): number {
  const prompt = Math.min(r.contextLength, r.bodyLen + t.promptMarginTokens);
  return Math.ceil((prompt * t.gweiPer1kIn + (r.maxTokens + t.reserveMarginTokens) * t.gweiPer1kOut) / 1000);
}

/** One request's charge from its usage counts, never above its worst case (§6; cached tokens bill at `in`). */
export function usageCharge(t: Terms, worst: number, usage: { promptTokens: number; completionTokens: number }): number {
  return Math.min(Math.ceil((usage.promptTokens * t.gweiPer1kIn + usage.completionTokens * t.gweiPer1kOut) / 1000), worst);
}

export interface Range {
  lo: number;
  hi: number;
}

/** One request's charge as the client can know it. */
export function requestRange(t: Terms, r: RequestShape, seen: Seen): Range {
  const worst = requestWorst(t, r);
  if (seen.status === 200) {
    const exact = seen.usage ? usageCharge(t, worst, seen.usage) : worst;
    return { lo: exact, hi: exact };
  }
  return { lo: 0, hi: worst };
}

/** The connection's charge as the client can know it: the fee once there is a request, at most the budget (§6). */
export function connectionRange(t: Terms, budget: number, requests: Range[]): Range {
  if (requests.length === 0) return { lo: 0, hi: 0 };
  const sum = (k: keyof Range) => requests.reduce((s, r) => s + r[k], t.sessionFeeGwei);
  return { lo: Math.min(sum("lo"), budget), hi: Math.min(sum("hi"), budget) };
}

/** Whether the node admits a request after the ones already admitted (`spent` with the fee, or 0), §5. */
export function admits(t: Terms, budget: number, spent: number, worst: number): boolean {
  const fee = spent === 0 ? t.sessionFeeGwei : 0;
  return spent + fee + worst <= budget;
}
