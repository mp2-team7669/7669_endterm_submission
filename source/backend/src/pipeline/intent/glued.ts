// @pipeline masking
/**
 * Words typed without spaces ("send0.1ETHtoBob", "whatismybalance"), split before anything reads
 * the message. The tagger and toLlm() only find whole words, so a glued prompt was misread (no
 * slots, wrong intent) and sent to the model unmasked: amount, token and a contact's name.
 *
 * Two kinds of token are split; everything else stays as typed:
 *   - plainly glued (a digit, a currency sign or a 0x address inside): the address is cut out, then
 *     letters | number ("0.1", ".001", "1,000", "1e18", "$5", "5%"), case changes ("ETHto|Bob") and
 *     dictionary words, with one unknown piece of 3+ letters allowed (a name: "eth to tarun")
 *   - lower-case letters only: only into 3+ pieces that are all common or wallet words
 *     ("what is my balance"), so names and compounds stay whole ("meera", "testnet", "hackathon")
 * Capitalised and mixed-case words without a digit are never split: names and brands ("Ananya", "WhatsApp").
 * A token changes only when it yields 2+ known words, so "web3" and "hunter2" stay as typed. A token
 * holding a secret cue, or the token after one, is never split ("password hunter2").
 * Run it only on a message with no secret found (scrubSecrets): the secret checks read the original.
 *
 * The normaliser is not changed (it must match the Python reference); spaced text is what the
 * models were trained on.
 */
import { RULES } from "./normalise/rules";

/**
 * Real two-letter words. The tokenizer vocabulary also holds "s", "m", "ba"..., which would chop names;
 * "a" and "i" are left out too ("met a mask", "correct i on").
 */
const SHORT_WORDS = new Set(
  "to is my me of on in at by an or it we us do go so up no as be he if hi".split(
    " ",
  ),
);
const SECRET_CUES = [
  "password",
  "passwd",
  "passcode",
  "pin",
  "otp",
  "code",
  "pwd",
];
/** A known word with one of these endings is known too: the vocabulary has "approval", not "approvals". */
const ENDINGS = ["s", "es", "ed", "ing", "er", "ers", "ly"];
/**
 * Tokenizer ids up to this are common words (the vocabulary is roughly in frequency order: "the" is
 * 1996, "balance" 5703, "anya" 21728). Rarer words would split names ("an anya"), so they don't count.
 */
const COMMON_ID = 8000;
const ADDRESS = /(0[xX][0-9a-fA-F]{40}(?![0-9a-fA-F]))/;
const NUMBER =
  /[$€£₹]?(?:\d+(?:\.\d+)?e\d+|\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?|\.\d+)%?/g;
/** Hex (with or without 0x), a cut address ("0xE56B...4a2a"), URL, email, ENS ("ana92.eth") / "usdc.e", other symbols. */
const STRUCTURED =
  /^0[xX]|[0-9a-fA-F]{16}|\.\.|:\/\/|[@/]|[A-Za-z0-9]\.[A-Za-z]|[^A-Za-z0-9.,$€£₹%]/;
const TRAILING = /[?!.,]+$/;
const MAX_RUN = 64; // shortcut: longer letter runs stay whole (O(n²) split); raise it if real prompts need it

/**
 * The dictionary: common words from the intent model's tokenizer, the wallet words the normaliser
 * fixes typos towards, and the tagger's token and chain names. Add address-book names per turn.
 */
export function glueDictionary(
  tokenizerJson: unknown,
  taggerConfig: unknown,
): Set<string> {
  const vocab =
    (tokenizerJson as { model?: { vocab?: Record<string, number> } })?.model
      ?.vocab ?? {};
  const cfg = (taggerConfig ?? {}) as {
    known_tokens?: string[];
    known_chains?: string[];
  };
  const common = Object.entries(vocab)
    .filter(([w, id]) => id <= COMMON_ID && /^[a-z]+$/.test(w))
    .map(([w]) => w);
  return new Set([
    ...common,
    ...RULES.domainVocab,
    ...(cfg.known_tokens ?? []),
    ...(cfg.known_chains ?? []),
  ]);
}

interface Split {
  pieces: string[];
  known: number;
  unknown: number;
  unknownChars: number;
}

/** Fewest unknown letters, then fewest pieces; at most one unknown piece (3+ letters) when allowed. */
function segment(
  run: string,
  isKnown: (w: string) => boolean,
  allowUnknown: boolean,
): Split | null {
  const s = run.toLowerCase();
  const best: (Split | undefined)[] = [
    { pieces: [], known: 0, unknown: 0, unknownChars: 0 },
  ];
  for (let i = 0; i < s.length; i++) {
    const b = best[i];
    if (!b) continue;
    for (let j = i + 1; j <= s.length; j++) {
      const k = isKnown(s.slice(i, j));
      if (!k && (!allowUnknown || j - i < 3 || b.unknown > 0)) continue;
      const c: Split = {
        pieces: [...b.pieces, run.slice(i, j)],
        known: b.known + (k ? 1 : 0),
        unknown: b.unknown + (k ? 0 : 1),
        unknownChars: b.unknownChars + (k ? 0 : j - i),
      };
      const o = best[j];
      if (
        !o ||
        c.unknownChars < o.unknownChars ||
        (c.unknownChars === o.unknownChars && c.pieces.length < o.pieces.length)
      )
        best[j] = c;
    }
  }
  return best[s.length] ?? null;
}

function splitToken(tok: string, isKnown: (w: string) => boolean): string {
  const tail = TRAILING.exec(tok)?.[0] ?? "";
  const body = tok.slice(0, tok.length - tail.length);
  if (
    body.length < 5 ||
    !/[A-Za-z]/.test(body) ||
    STRUCTURED.test(body.replace(ADDRESS, ""))
  )
    return tok;
  if (SECRET_CUES.some((c) => body.toLowerCase().includes(c))) return tok;

  // Lower-case letters only: all pieces known, at least three ("whatismybalance", not "meera" or "testnet").
  if (/^[a-z]+$/.test(body)) {
    if (isKnown(body) || body.length > MAX_RUN) return tok;
    const sp = segment(body, isKnown, false);
    return sp && sp.pieces.length >= 3 ? sp.pieces.join(" ") + tail : tok;
  }
  if (!ADDRESS.test(body) && !/[\d$€£₹]/.test(body)) return tok; // "Ananya", "WhatsApp": names and brands

  let known = 0;
  const letters = (run: string): string[] => {
    if (run.length > MAX_RUN) return [run];
    if (isKnown(run.toLowerCase())) {
      known++; // a real word is never cut into smaller ones ("abandon" is not "a band on")
      return [run];
    }
    const sp = segment(run, isKnown, true);
    if (!sp || (sp.pieces.length > 1 && sp.known < 2)) return [run]; // "what·sapp": not a split
    known += sp.known;
    return sp.pieces;
  };
  const parts = body
    .split(ADDRESS)
    .filter(Boolean)
    .flatMap((p) =>
      ADDRESS.test(p)
        ? [p]
        : p
            .replace(NUMBER, " $& ")
            .trim()
            .split(/ +/)
            .flatMap((q) =>
              /^[A-Za-z]+$/.test(q)
                ? q
                    .replace(/([a-z])([A-Z])/g, "$1 $2")
                    .split(" ")
                    .flatMap(letters)
                : [q],
            ),
    );
  return known >= 2 && parts.length > 1 ? parts.join(" ") + tail : tok;
}

/** `text` with glued words split; whitespace between tokens is kept. `words`: lower-case dictionary. */
export function splitGlued(text: string, words: ReadonlySet<string>): string {
  const inDict = (w: string) =>
    SHORT_WORDS.has(w) || (w.length >= 3 && words.has(w));
  const isKnown = (w: string) =>
    inDict(w) ||
    ENDINGS.some((e) => {
      const stem = w.slice(0, -e.length);
      return (
        w.endsWith(e) &&
        stem.length >= 3 &&
        (inDict(stem) || inDict(stem + "e"))
      );
    });
  let afterCue = false;
  return text.replace(/\S+/g, (tok) => {
    const out = afterCue ? tok : splitToken(tok, isKnown);
    afterCue = SECRET_CUES.includes(tok.toLowerCase().replace(/[^a-z]/g, ""));
    return out;
  });
}
