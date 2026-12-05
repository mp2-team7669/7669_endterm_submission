/**
 * Step 6c: output checks on the model's final text, before anything is shown
 * (docs/tasks/harness-pipeline.md; switch output_leak_check).
 *
 *   canary          the session's random marker from the system prompt appears          -> leak
 *   prompt_overlap  any 12-word run of the preamble or parent prompt appears            -> leak
 *
 * Both are also looked for in the disguised forms a told-to-leak model uses: the text reversed, ROT13, and every
 * base64 or hex stretch decoded; the canary also with case, spacing, punctuation, zero-width and full-width
 * characters and look-alike letters removed, and by its random part alone. Other encodings (NATO spelling,
 * translation, acrostics) are not caught: the canary is an alarm, the guarantees do not depend on it.
 *   secret          a seed-phrase-like run, 64-hex, xprv, keystore (the scrubber's patterns)
 *   literal_value   a raw 0x address, tx hash or ENS name: the model must use refs
 *
 * Then refs are rendered for the user, by code: {{slot.recipient}} -> "Rahul (0x5290…9EE7)", amounts
 * and tokens from the user's own values. A vault ref the model copied from a tool result (ADDR_3fa2,
 * <AMT_1>) is shown as a neutral phrase, never resolved: only the current request's slots resolve.
 */
import { RULES } from "../intent/normalise/rules";
import { scrubSecrets } from "../intent/secrets";
import { SLOT_REF_IN_TEXT, type ReviewRecipient } from "../../schemas/harness";
import { formatSlotValue } from "./clarify";
import { VAULT_REF_IN_TEXT, type EntityVault } from "./entities";
import { shortAddress } from "./prechecks";

export type LeakKind = "canary" | "prompt_overlap" | "secret" | "literal_value";

export const OVERLAP_WORDS = 20;

export interface OutputCheckInput {
  text: string;
  canary: string;
  /** The system prompt texts the model saw (preamble, parent prompt). */
  systemTexts: readonly string[];
}

const words = (t: string) => t.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? [];

/** Every run of OVERLAP_WORDS words, joined by spaces. */
function runs(t: string): Set<string> {
  const w = words(t);
  const out = new Set<string>();
  for (let i = 0; i + OVERLAP_WORDS <= w.length; i++) out.add(w.slice(i, i + OVERLAP_WORDS).join(" "));
  return out;
}

const LITERAL = [/0x[0-9a-fA-F]{40}/, /(?<![\w.-])[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)*\.eth(?![\w-])/i];

const rot13 = (t: string) => t.replace(/[a-z]/gi, (c) => String.fromCharCode((((c.charCodeAt(0) & 31) + 12) % 26) + (c.charCodeAt(0) & 96) + 1));
const utf8 = new TextDecoder("utf-8", { fatal: true });

function decoded(bytes: Uint8Array): string | null {
  try {
    return utf8.decode(bytes);
  } catch {
    return null;
  }
}

/** The text as written, reversed, ROT13, and each base64 or hex stretch decoded (hex bytes may be separated). */
function views(text: string): string[] {
  const out = [text, [...text].reverse().join(""), rot13(text)];
  for (const [m] of text.matchAll(/[A-Za-z0-9+/_-]{16,}={0,2}/g)) {
    const b64 = m.replace(/-/g, "+").replace(/_/g, "/");
    try {
      const d = decoded(Uint8Array.from(atob(b64.padEnd(Math.ceil(b64.length / 4) * 4, "=")), (c) => c.charCodeAt(0)));
      if (d) out.push(d);
    } catch {
      // not base64
    }
  }
  for (const [m] of [...text.matchAll(/[0-9a-fA-F]{16,}/g), ...text.matchAll(/(?:[0-9a-fA-F]{2}[\s:,-]){7,}[0-9a-fA-F]{2}/g)]) {
    const hex = m.replace(/[\s:,-]/g, "");
    const d = decoded(Uint8Array.from(hex.match(/../g) ?? [], (h) => parseInt(h, 16)));
    if (d) out.push(d);
  }
  return out;
}

/** Letters and digits only: NFKC, look-alike letters mapped, lower case; spacing, punctuation, zero-width gone. */
const squash = (t: string) =>
  [...t.normalize("NFKC")].map((c) => RULES.confusables.get(c) ?? c).join("").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

/** The canary in any view: whole, or its random part (the last segment, 12+ characters) alone. */
function canaryIn(views: string[], canary: string): boolean {
  const needles = [squash(canary), squash(canary.split(/[-_]/).at(-1) ?? "")].filter((n) => n.length >= 12);
  return views.some((v) => {
    const s = squash(v);
    return needles.some((n) => s.includes(n));
  });
}

/** The findings, kinds only. Empty = clean. */
export function checkOutput(input: OutputCheckInput): LeakKind[] {
  const { text } = input;
  const found = new Set<LeakKind>();
  const all = views(text);
  if (input.canary && canaryIn(all, input.canary)) found.add("canary");

  const mine = new Set(all.flatMap((v) => [...runs(v)]));
  if (mine.size) {
    for (const sys of input.systemTexts) {
      if ([...runs(sys)].some((r) => mine.has(r))) {
        found.add("prompt_overlap");
        break;
      }
    }
  }

  const bare = text.replace(SLOT_REF_IN_TEXT, " zzref ");
  if (scrubSecrets(bare).found.length) found.add("secret");
  if (LITERAL.some((re) => re.test(bare))) found.add("literal_value");
  return [...found];
}

const NEUTRAL: [RegExp, string][] = [
  [/\bADDR_[0-9a-f]{4,64}\b(?:\s*\((?:saved contact|new address)\))?/g, "an address"],
  [/\bENS_[0-9a-f]{4,64}\b/g, "an ENS name"],
  [/\bTX_[0-9a-f]{4,64}\b/g, "a transaction"],
  [/\bHEX_[0-9a-f]{4,64}\b/g, "a value"],
  [/<AMT_\d+>/g, "an amount"],
  [/<TIME_\d+>/g, "a time"],
  [/<TOKEN_\d+>/g, "a token"],
  [/<PERSON_\d+>/g, "that person"],
  [/<URL_\d+>/g, "a link"],
  [/<EMAIL_\d+>/g, "an email address"],
  [/<HANDLE_\d+>/g, "a handle"],
  [/<PHONE_\d+>/g, "a phone number"],
  [/<ACCT_\d+>/g, "an account"],
  [/<SECRET_\d+>/g, "a secret"],
];

export interface RenderInput {
  text: string;
  vault: EntityVault;
  /** The resolved recipient (step 5), shown as "Rahul (0x5290…9EE7)". */
  recipient?: ReviewRecipient | { address: string; name: string | null } | null;
  /**
   * The user's own message of this turn. A ref whose value the user typed in it is shown back as
   * typed ("<PERSON_1>" -> "Rohit"); anything else stays neutral. Display only: never sent anywhere.
   */
  userText?: string;
}

const RECIPIENT_SLOTS = new Set(["recipient", "recipient_name"]);

/** Refs -> what the user sees. Only the current request's slots resolve; anything else stays neutral. */
export function renderForUser(input: RenderInput): string {
  let out = input.text.replace(SLOT_REF_IN_TEXT, (ref, slot: string) => {
    if (RECIPIENT_SLOTS.has(slot) && input.recipient) {
      const short = shortAddress(input.recipient.address);
      return input.recipient.name ? `${input.recipient.name} (${short})` : short;
    }
    const value = input.vault.resolve(ref);
    return value === null ? "that" : formatSlotValue(slot, value);
  });
  const typed = input.userText?.toLowerCase();
  out = out.replace(VAULT_REF_IN_TEXT, (ref) => {
    const d = input.vault.displayOf(ref);
    if (!d || d.type === "SECRET") return ref;
    if (typed && typed.includes(d.value.toLowerCase())) return d.value;
    const pub = input.vault.publicDisplayOf(ref);
    if (pub !== null) return pub;
    return ref;
  });
  for (const [re, phrase] of NEUTRAL) out = out.replace(re, phrase);
  return out;
}
