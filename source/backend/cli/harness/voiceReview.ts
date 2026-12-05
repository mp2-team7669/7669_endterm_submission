// @pipeline voice-input
/**
 * The terminal side of the transcript review: the transcript cleaned of terminal control characters and
 * styled, "What PAWS will read" as lines, and the VOICE CHECK table after a review card. Which values are
 * highlighted, and what PAWS will read, come from the shared src/speech/review.ts (the desktop app uses the
 * same module through the bridge). Display only: nothing here changes the text or decides anything.
 */
import { getChain, SEPOLIA } from "../../src/chain";
import type { HarnessResponse } from "../../src/schemas/harness";
import { highlightTranscript as highlight, summaryRows, VOICE_WARNING, type Field, type Highlights, type SpanKind } from "../../src/speech/review";
import { ansi, clean } from "./render";

export { highlightTranslation, VOICE_WARNING, type Highlights, type Span, type SpanKind } from "../../src/speech/review";

/** A transcript as shown and checked: terminal control characters removed, trimmed. */
export const cleanTranscriptText = (transcript: string) => clean(transcript).trim();

/** The shared highlighting, on the transcript cleaned for the terminal (that exact text is shown and sent). */
export const highlightTranscript = (transcript: string): Promise<Highlights> => highlight(cleanTranscriptText(transcript));

const STYLE: Readonly<Record<SpanKind, (s: string) => string>> = {
  amount: ansi("1;33"),
  token: ansi("1;36"),
  address: ansi("1;35"),
  ens: ansi("1;35"),
  network: ansi("1;32"),
  recipient: ansi("1;4"),
  txhash: ansi("1;34"),
};
const WARN = ansi("33");

/**
 * The transcript with each value styled, then what PAWS will read as a block (intent, amount, token,
 * recipient, address, network; a missing transaction value says "needs confirmation"), each value with
 * its label as well as its colour, and the warning. Informational: it authorises nothing.
 */
export function reviewLines(h: Highlights): string[] {
  let styled = "";
  let at = 0;
  for (const s of h.spans) {
    styled += h.text.slice(at, s.start) + STYLE[s.kind](h.text.slice(s.start, s.end));
    at = s.end;
  }
  const lines = [`Transcript: ${styled}${h.text.slice(at)}`];
  const rows = summaryRows(h);
  if (!rows.length) return lines;
  const show = (r: (typeof rows)[number]) => (r.span && r.text !== null ? STYLE[r.span.kind](r.text) : (r.text ?? "needs confirmation"));
  lines.push("What PAWS will read (check it; this is not an approval):", ...rows.map((r) => `  ${r.label.padEnd(14)} ${show(r)}`));
  if (h.financial) lines.push(WARN(VOICE_WARNING));
  return lines;
}

/**
 * The VOICE CHECK rows: each value on the review card next to the transcript it came from. It flags
 * values the transcript didn't say or said differently (an address typed in a follow-up, a network
 * nobody named); it can't flag a mishearing, because the card was read from the same text.
 */
export function voiceCheckRows(h: Highlights, r: Pick<Extract<HarnessResponse, { kind: "draft" }>, "draft" | "review">): [string, string][] {
  const said = (field: Field) => {
    const s = h.spans.find((x) => x.field === field);
    return s && h.text.slice(s.start, s.end);
  };
  const c = r.review;
  // swaps are prepared on Sepolia only; a send names its chain
  const network = getChain(r.draft.kind === "send" ? r.draft.preview.chainId : SEPOLIA).name;
  const rows: [string, string][] = [
    ["Transcript", h.text],
    ["Amount", compare(c.amount, said("amount"), sameAmount)],
    ["Token", compare(c.token, said("token"), sameText)],
  ];
  if (c.tokenOut) rows.push(["Token you get", compare(c.tokenOut, said("tokenOut"), sameText)]);
  if (c.recipient) {
    const { address, name } = c.recipient;
    rows.push(["Recipient", compare(address, said("recipient"), (_, s) => sameText(address, s) || (name !== null && sameText(name, s)))]);
  }
  rows.push(["Network", compare(network, said("network"), sameText)]);
  return rows;
}

function compare(card: string, said: string | undefined, same: (card: string, said: string) => boolean): string {
  if (said === undefined) return `${card}  (not in the transcript)`;
  return same(card, said) ? card : `${card}  ≠ the transcript said "${said}"`;
}

const sameText = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * Decimal strings by value: "0.0180" = "0.018", "0,01" = "0.01". A comma before exactly three digits
 * ("1,000") is read as a thousands separator, so it never matches "1"; anything else unparsed compares as
 * text. When unsure, the row shows ≠ rather than hiding a difference.
 */
function sameAmount(a: string, b: string): boolean {
  const value = (s: string) => {
    const t = s.trim().replace(/,(?=\d{3}(?!\d))/g, "");
    const m = /^(\d*)[.,]?(\d*)$/.exec(t);
    return m ? `${(m[1] ?? "").replace(/^0+/, "")}.${(m[2] ?? "").replace(/0+$/, "")}` : t;
  };
  return value(a) === value(b);
}
