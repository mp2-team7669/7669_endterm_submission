/**
 * EntityVault: stable references for values that must never reach a model (docs/tasks/harness-pipeline.md §5).
 *
 *   addresses, ENS names, tx hashes, other hex  ->  ADDR_3fa2 / ENS_91bc / TX_07de / HEX_5d10
 *       an HMAC-SHA256 over the value, keyed per session, so the same value always gets the same ref
 *       and a ref says nothing about the value. A later per-profile key makes refs persistent with
 *       no other change. Two values whose short refs collide get a longer one.
 *   amounts, exact times, unknown tokens        ->  <AMT_1> / <TIME_1> / <TOKEN_1>
 *   names, URL paths, emails, handles, phones,
 *   account refs, API-key-shaped secrets         ->  <PERSON_1> / <URL_1> / <EMAIL_1> / <HANDLE_1> /
 *                                                    <PHONE_1> / <ACCT_1> / <SECRET_1>
 *       numbered in order of first use within the session; the same value keeps its number.
 *   the current request's slots                 ->  {{slot.recipient}}
 *
 * resolve() turns a ref back into a value ONLY for the current request's slots: a ref the model
 * copied from a tool result or an earlier turn resolves to nothing, so it can never become an
 * action's argument.
 */
import { concat, sha256, stringToBytes, toHex } from "viem";
import { SLOT_REF, slotRef } from "../../schemas/harness";

export const HASHED_TYPES = ["ADDR", "ENS", "TX", "HEX"] as const;
export const NUMBERED_TYPES = ["AMT", "TIME", "TOKEN", "PERSON", "URL", "EMAIL", "HANDLE", "PHONE", "ACCT", "SECRET"] as const;
export type RefType = (typeof HASHED_TYPES)[number] | (typeof NUMBERED_TYPES)[number];

const HASHED: ReadonlySet<string> = new Set(HASHED_TYPES);

/** A ref made by refFor(), anywhere in a text. */
export const VAULT_REF_IN_TEXT = /\b(?:ADDR|ENS|TX|HEX)_[0-9a-f]{4,64}\b|<(?:AMT|TIME|TOKEN|PERSON|URL|EMAIL|HANDLE|PHONE|ACCT|SECRET)_\d+>/g;

/** HMAC-SHA256 (RFC 2104) over viem's synchronous sha256, so it runs the same in Node and the worker. */
export function hmacSha256(key: Uint8Array, message: Uint8Array): Uint8Array {
  const block = 64;
  const k = key.length > block ? sha256(key, "bytes") : key;
  const k0 = new Uint8Array(block);
  k0.set(k);
  const ipad = k0.map((b) => b ^ 0x36);
  const opad = k0.map((b) => b ^ 0x5c);
  return sha256(concat([opad, sha256(concat([ipad, message]), "bytes")]), "bytes");
}

/** The form a value is compared and hashed in: case-insensitive for hex and names, symbols upper case. */
export function canonical(value: string, type: RefType): string {
  const v = value.trim().normalize("NFKC");
  if (type === "TOKEN") return v.toUpperCase();
  if (type === "AMT") return v.replace(/,/g, "").replace(/^[$₹€£]\s*/u, "").replace(/\s*%$/, "");
  return v.toLowerCase();
}

export interface CurrentSlot {
  value: string;
}

export class EntityVault {
  private readonly byKey = new Map<string, string>();
  private readonly byRef = new Map<string, { type: RefType; value: string; display: string }>();
  private readonly counters = new Map<RefType, number>();
  private readonly publicRefs = new Map<string, string>();
  private slots: Readonly<Record<string, CurrentSlot>> = {};

  /** `key`: 32 random bytes per session (later: per profile, from the encrypted store). */
  constructor(private readonly key: Uint8Array) {
    if (key.length < 16) throw new Error("EntityVault key must be at least 16 bytes");
  }

  static forSession(): EntityVault {
    return new EntityVault(globalThis.crypto.getRandomValues(new Uint8Array(32)));
  }

  /** The stable ref for a value. Never returns the value itself. */
  refFor(value: string, type: RefType): string {
    const canon = canonical(value, type);
    const mapKey = `${type}:${canon}`;
    const known = this.byKey.get(mapKey);
    if (known) return known;

    let ref: string;
    if (HASHED.has(type)) {
      const digest = toHex(hmacSha256(this.key, stringToBytes(mapKey))).slice(2);
      let len = 4;
      ref = `${type}_${digest.slice(0, len)}`;
      while (this.byRef.has(ref) && len < digest.length) {
        len += 2;
        ref = `${type}_${digest.slice(0, len)}`;
      }
    } else {
      const n = (this.counters.get(type) ?? 0) + 1;
      this.counters.set(type, n);
      ref = `<${type}_${n}>`;
    }
    this.byKey.set(mapKey, ref);
    this.byRef.set(ref, { type, value: canon, display: value.trim() });
    return ref;
  }

  /** Sets the current request's slots. Only these can be resolved, by slot ref or by vault ref. */
  setRequest(slots: Readonly<Record<string, CurrentSlot>>): void {
    this.slots = { ...slots };
  }

  clearRequest(): void {
    this.slots = {};
  }

  /** The current request's slot names. */
  slotNames(): string[] {
    return Object.keys(this.slots);
  }

  /** The slot of the current request holding this value, if any. */
  slotFor(value: string, type: RefType): string | null {
    const canon = canonical(value, type);
    for (const [name, s] of Object.entries(this.slots)) if (canonical(s.value, type) === canon) return name;
    return null;
  }

  /** `{{slot.<name>}}` for a slot of the current request; throws for any other name. */
  slotRef(name: string): string {
    if (!Object.hasOwn(this.slots, name)) throw new Error(`no slot '${name}' in the current request`);
    return slotRef(name);
  }

  /**
   * The value behind a ref, or null. `{{slot.x}}` resolves to the current request's slot x; a vault
   * ref resolves only if its value is one of the current request's slot values.
   */
  resolve(ref: string): string | null {
    const slot = SLOT_REF.exec(ref);
    if (slot) return Object.hasOwn(this.slots, slot[1]!) ? this.slots[slot[1]!]!.value : null;
    const entry = this.byRef.get(ref);
    if (!entry) return null;
    const name = this.slotFor(entry.value, entry.type);
    return name ? this.slots[name]!.value : null;
  }

  /** The value behind a ref as the user first typed it, for showing back to that user only. Never sent. */
  displayOf(ref: string): { type: RefType; value: string } | null {
    const e = this.byRef.get(ref);
    return e ? { type: e.type, value: e.display } : null;
  }

  /** Refs created so far, for snapshotting before masking public web search results. */
  refSnapshot(): Set<string> {
    return new Set(this.byRef.keys());
  }

  /**
   * Registers a non-secret public value tagged from vetted web search output (after Prompt Guard) so
   * its placeholder can be restored in the final user answer without relaxing wallet/contact privacy.
   */
  markPublicValue(rawValue: string, type: Extract<RefType, "AMT" | "TIME" | "TOKEN">, displayText?: string): string {
    const existed = this.byKey.has(`${type}:${canonical(rawValue, type)}`);
    const ref = this.refFor(rawValue, type);
    if (!existed && this.slotFor(rawValue, type) === null) {
      this.publicRefs.set(ref, (displayText ?? rawValue).trim());
    }
    return ref;
  }

  /** Marks newly minted safe AMT/TIME/TOKEN refs (not present in `before`) as restorable public web refs. */
  markNewRefsPublic(before: ReadonlySet<string>): void {
    for (const [ref, entry] of this.byRef) {
      if (before.has(ref) || entry.type === "SECRET" || entry.type === "ADDR" || entry.type === "TX" || entry.type === "HEX") continue;
      if (entry.type === "AMT" || entry.type === "TIME" || entry.type === "TOKEN") {
        if (this.slotFor(entry.value, entry.type) === null && !this.publicRefs.has(ref)) {
          this.publicRefs.set(ref, entry.display);
        }
      }
    }
  }

  /** Returns the original display string if `ref` came from vetted public web search results. */
  publicDisplayOf(ref: string): string | null {
    return this.publicRefs.get(ref) ?? null;
  }

  /** Values that must never appear in outgoing text (for the gate's last scan). Kept in memory only. */
  sensitiveValues(): { type: RefType | "SLOT"; value: string; slot?: string }[] {
    return [
      ...[...this.byRef.values()].map((e) => ({ type: e.type, value: e.value })),
      ...Object.entries(this.slots).map(([slot, s]) => ({ type: "SLOT" as const, value: s.value, slot })),
    ];
  }

  /** Wipes all session-scoped refs, slots, and the HMAC key from memory. */
  wipe(): void {
    this.byKey.clear();
    this.byRef.clear();
    this.counters.clear();
    this.publicRefs.clear();
    this.slots = {};
    this.key.fill(0);
  }
}
