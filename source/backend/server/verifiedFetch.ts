// @pipeline verified-reads
/**
 * Sits between the bridge's RPC clients (viem and createRpcClient) and the Tor transport. Every
 * JSON-RPC request for a method the verifier proves (src/verify/verifier.ts) is answered from proofs;
 * everything else (gas estimates, fee history, broadcasts, logs) goes to the RPC as before.
 *
 * When a read can't be verified, the caller's read policy decides:
 *   signing  the read fails: nothing is prepared, quoted, scheduled or reported on unproven data
 *   display  the RPC's answer is used and reported as unverified (`onUnverified`)
 * Everything defaults to `signing`; the bridge marks only display reads.
 */
import { z } from "zod";
import { UNVERIFIED_MESSAGE } from "../src/verify/unverified";
import { VERIFIED_METHODS, VerifiedRevert, type Verifier } from "../src/verify/verifier";

export type ReadPolicy = "display" | "signing";

export interface VerifiedFetchOptions {
  /** The bridge's checked RPC fetch (fixed endpoints, Tor, egress log). */
  upstream: typeof fetch;
  /** The verifier, started on first use; rejects while it can't start. */
  verifier: () => Promise<Verifier>;
  /** Whether this endpoint's reads are verified at all (the remote Sepolia endpoint; never loopback). */
  applies: (url: string) => boolean;
  /** Runtime Light client switch. False bypasses Merkle verification and forwards to the upstream RPC. */
  enabled?: () => boolean;
  policy: () => ReadPolicy;
  /** A display read that used the RPC's answer. */
  onUnverified: (method: string) => void;
}

/**
 * `applies` for an endpoint list: true for every one of `urls`. Every URL, fallbacks included: viem's
 * fallback() retries a read that failed verification on the next URL, which must not answer it unverified.
 */
export function appliesToAll(urls: readonly string[]): (url: string) => boolean {
  const hrefs = new Set(urls.map((u) => new URL(u).href));
  return (url) => URL.canParse(url) && hrefs.has(new URL(url).href);
}

const requestSchema =z.object({ jsonrpc: z.literal("2.0").optional(), id: z.union([z.number(), z.string(), z.null()]), method: z.string(), params: z.array(z.unknown()).default([]) });
type Request = z.infer<typeof requestSchema>;
const answerSchema = z.object({ id: z.union([z.number(), z.string(), z.null()]) }).loose();

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

export function createVerifiedFetch(opts: VerifiedFetchOptions): typeof fetch {
  /** One request's answer object, or null when it must go to the RPC. */
  async function answer(req: Request): Promise<Record<string, unknown> | null> {
    if (!VERIFIED_METHODS.has(req.method)) return null;
    try {
      const verifier = await opts.verifier();
      return { jsonrpc: "2.0", id: req.id, result: await verifier.request(req.method, req.params) };
    } catch (e) {
      if (e instanceof VerifiedRevert) return { jsonrpc: "2.0", id: req.id, error: { code: 3, message: "execution reverted", data: e.data } };
      if (opts.policy() === "display") {
        opts.onUnverified(req.method);
        return null;
      }
      return { jsonrpc: "2.0", id: req.id, error: { code: -32000, message: UNVERIFIED_MESSAGE } };
    }
  }

  return async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (opts.enabled?.() === false || !opts.applies(url) || typeof init?.body !== "string") return opts.upstream(input, init);
    let parsed: unknown;
    try {
      parsed = JSON.parse(init.body);
    } catch {
      return opts.upstream(input, init);
    }
    const single = requestSchema.safeParse(parsed);
    if (single.success) {
      const a = await answer(single.data);
      return a ? json(a) : opts.upstream(input, init);
    }
    const batch = z.array(requestSchema).safeParse(parsed);
    if (!batch.success) return opts.upstream(input, init);
    const answers = await Promise.all(batch.data.map(answer));
    const rest = batch.data.filter((_, i) => answers[i] === null);
    let forwarded: unknown[] = [];
    if (rest.length) {
      const response = await opts.upstream(input, { ...init, body: JSON.stringify(rest) });
      if (!response.ok) return response;
      forwarded = z.array(answerSchema).parse(await response.json());
    }
    const byId = new Map(forwarded.map((f) => [answerSchema.parse(f).id, f]));
    return json(batch.data.map((req, i) => answers[i] ?? byId.get(req.id) ?? { jsonrpc: "2.0", id: req.id, error: { code: -32603, message: "No answer from the RPC." } }));
  };
}
