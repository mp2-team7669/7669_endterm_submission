/**
 * Step 6c: output checks on the model's final text, before anything is shown
 * (docs/tasks/harness-pipeline.md; switch output_leak_check).
 *
 *   canary          the session's random marker from the system prompt appears          -> leak
 *   prompt_overlap  any 12-word run of the preamble or parent prompt appears verbatim   -> leak
 *   secret          a seed-phrase-like run, 64-hex, xprv, keystore (the scrubber's patterns)
 *   literal_value   a raw 0x address, tx hash or ENS name: the model must use refs
 *
 * Then refs are rendered for the user, by code: {{slot.recipient}} -> "Rahul (0x5290…9EE7)", amounts
 * and tokens from the user's own values. A vault ref the model copied from a tool result (ADDR_3fa2,
 * <AMT_1>) is shown as a neutral phrase, never resolved: only the current request's slots resolve.
 */
import { scrubSecrets } from "../intent/secrets";
import { SLOT_REF_IN_TEXT, type ReviewRecipient } from "../../schemas/harness";
import { formatSlotValue } from "./clarify";
import { VAULT_REF_IN_TEXT, type EntityVault } from "./entities";
import { shortAddress } from "./prechecks";

export type LeakKind = "canary" | "prompt_overlap" | "secret" | "literal_value";

export const OVERLAP_WORDS = 12;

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

/** The findings, kinds only. Empty = clean. */
export function checkOutput(input: OutputCheckInput): LeakKind[] {
  const { text } = input;
  const found = new Set<LeakKind>();
  if (input.canary && text.includes(input.canary)) found.add("canary");

  const mine = runs(text);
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
  if (typed) {
    out = out.replace(VAULT_REF_IN_TEXT, (ref) => {
      const d = input.vault.displayOf(ref);
      return d && d.type !== "SECRET" && typed.includes(d.value.toLowerCase()) ? d.value : ref;
    });
  }
  for (const [re, phrase] of NEUTRAL) out = out.replace(re, phrase);
  return out;
}
