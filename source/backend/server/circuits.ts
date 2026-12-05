// @pipeline tor
/**
 * Which Tor circuit each bridge request uses. Every RPC request runs under the circuit group of the
 * account it concerns, so the RPC provider cannot link one account's requests to another's: the reads,
 * the preparation and the broadcast of A's transaction all use A's group. A signed transaction names its
 * sender anyway, so a broadcast needs no circuit of its own; what matters is that it never shares one
 * with another account.
 *
 * Requests about no account (head, chain id, fees, whole blocks) share "public". Any other subject (a
 * recipient looked up, a transaction hash, an ENS name) gets its own group. A group is an HMAC of the
 * subject under a per-process secret: a local label that never names an address, even in Tor's logs.
 */
import { createHmac, randomBytes } from "node:crypto";

export const PUBLIC_GROUP = "public";

export interface SenderLookup {
  /** The account a prepared send spends from, if the bridge still holds it. */
  send(id: string): string | undefined;
  /** The account a prepared swap spends from, if the bridge still holds it. */
  swap(id: string): string | undefined;
  /** The account a prepared batch pays from, if the bridge still holds it. */
  batch?(id: string): string | undefined;
}

export function createCircuits(senders: SenderLookup, secret: Uint8Array = randomBytes(32)) {
  const group = (subject: string) => createHmac("sha256", secret).update(subject.toLowerCase()).digest("hex").slice(0, 16);
  const text = (v: unknown) => (typeof v === "string" && v ? v : undefined);

  return {
    group,
    /** The circuit group for one bridge request. */
    isolationFor(method: string, p: Record<string, unknown>): string {
      const id = text(p.id) ?? "";
      let subject: string | undefined;
      if (method === "internal.network.read") {
        const op = p.operation;
        subject = op === "recipientCode" ? text(p.address) : op === "transaction" || op === "receipt" ? text(p.hash) : text(p.account);
      } else if (method === "send.broadcast" || method === "internal.send.attachSigned") {
        subject = senders.send(id);
      } else if (method === "swap.simulate" || method === "swap.broadcast" || method === "internal.swap.unsigned" || method === "internal.swap.attachSigned") {
        subject = senders.swap(id);
      } else if (method === "batch.broadcast" || method === "internal.batch.unsigned" || method === "internal.batch.attachSigned") {
        subject = senders.batch?.(id);
      } else {
        subject = text(p.from) ?? text(p.address) ?? text(p.account) ?? text(p.hash) ?? text(p.name);
      }
      return subject ? group(subject) : PUBLIC_GROUP;
    },
  };
}
