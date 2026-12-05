// @pipeline verified-reads
/**
 * What a kind of call touched last time (accounts and storage slots, never their values), so the next
 * call can prove that set in one batch instead of first asking the RPC for an access list. Only ever a
 * hint: values are always proven against the current state root, and anything the call touches beyond
 * the set is loaded by proof (evm.ts).
 *
 * Keyed by the caller, the target, the function and every address in the call data, so a set is only
 * reused for exactly the same addresses: one account's slots never travel on another account's
 * circuit. Only sets for public calls (every address named is a listed contract or token) are written
 * to disk; anything that names a user's account stays in memory.
 */
import { readFileSync, writeFileSync } from "node:fs";
import type { Hex } from "viem";
import { z } from "zod";

/** Address → slots. */
export type TouchedSet = Map<string, Hex[]>;

export interface Recall {
  get(key: string): TouchedSet | undefined;
  remember(key: string, isPublic: boolean, touched: Map<string, Set<Hex>>): void;
}

export interface RecallOptions {
  /** Where public sets persist across restarts; none: memory only. */
  file?: string;
  maxKeys?: number;
  maxAccounts?: number;
  maxSlots?: number;
}

const ZERO = "0x0000000000000000000000000000000000000000";
const WORD = 64;

/** Addresses in ABI-encoded call data: 32-byte words with 12 zero bytes and a large 20-byte value. */
function addressesIn(data: Hex): string[] {
  const body = data.slice(10);
  const out = new Set<string>();
  for (let i = 0; i + WORD <= body.length; i += WORD) {
    const word = body.slice(i, i + WORD);
    if (word.startsWith("000000000000000000000000") && BigInt(`0x${word.slice(24)}`) >= 2n ** 128n) out.add(`0x${word.slice(24)}`);
  }
  return [...out].sort();
}

/** The recall key of a call, and every address it names (caller, target, call data). */
export function recallKey(call: { from: Hex; to: Hex; data: Hex }): { key: string; addresses: string[] } {
  const named = addressesIn(call.data);
  const from = call.from.toLowerCase();
  const to = call.to.toLowerCase();
  return {
    key: `${from}|${to}|${call.data.slice(0, 10)}|${named.join(",")}`,
    addresses: [...new Set([...(from === ZERO ? [] : [from]), to, ...named])],
  };
}

const fileSchema = z.record(z.string(), z.array(z.tuple([z.string().regex(/^0x[0-9a-f]{40}$/), z.array(z.string().regex(/^0x[0-9a-f]{64}$/))])));

export function createRecall(opts: RecallOptions = {}): Recall {
  const maxKeys = opts.maxKeys ?? 200;
  const maxAccounts = opts.maxAccounts ?? 64;
  const maxSlots = opts.maxSlots ?? 2_000;
  const sets = new Map<string, TouchedSet>();
  const publicKeys = new Set<string>();

  if (opts.file) {
    try {
      const parsed = fileSchema.safeParse(JSON.parse(readFileSync(opts.file, "utf8")));
      if (parsed.success) {
        for (const [key, entries] of Object.entries(parsed.data).slice(0, maxKeys)) {
          sets.set(key, new Map(entries.map(([a, slots]): [string, Hex[]] => [a, slots.map((s): Hex => `0x${s.slice(2)}`)])));
          publicKeys.add(key);
        }
      }
    } catch {
      // no file yet, or unreadable: start empty (it only saves a round trip)
    }
  }

  function save() {
    if (!opts.file) return;
    const out: Record<string, [string, Hex[]][]> = {};
    for (const key of publicKeys) {
      const set = sets.get(key);
      if (set) out[key] = [...set];
    }
    try {
      writeFileSync(opts.file, JSON.stringify(out), { mode: 0o600 });
    } catch {
      // the disk copy only saves a round trip after a restart
    }
  }

  return {
    get: (key) => sets.get(key),
    remember(key, isPublic, touched) {
      const set: TouchedSet = new Map();
      let slots = 0;
      for (const [address, s] of touched) {
        if (set.size >= maxAccounts) break;
        const list = [...s].slice(0, Math.max(0, maxSlots - slots));
        slots += list.length;
        set.set(address.toLowerCase(), list);
      }
      sets.delete(key);
      sets.set(key, set);
      for (const old of sets.keys()) {
        if (sets.size <= maxKeys) break;
        sets.delete(old);
        publicKeys.delete(old);
      }
      if (isPublic) {
        publicKeys.add(key);
        save();
      }
    },
  };
}
