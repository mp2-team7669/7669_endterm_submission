// @pipeline verified-reads
/**
 * Execution-layer proof requests: eth_getProof, eth_getCode and eth_createAccessList, as one JSON-RPC
 * batch per round trip. Providers are tried in order. A provider that hasn't answered after
 * `hedgeMs` gets company: the same batch also goes to the next one, and the first complete answer wins.
 * That's safe because nothing here is trusted: every proof is checked against the verified state root
 * and every piece of code against its proven hash (state.ts), so a provider can only be slow or
 * useless, never believed.
 */
import type { Hex } from "viem";
import { z } from "zod";
import type { ProofProvider } from "./evm";

const answerSchema = z.array(
  z.object({ id: z.number(), result: z.unknown().optional(), error: z.object({ message: z.string() }).optional() }),
);
const accessListSchema = z.object({ accessList: z.array(z.unknown()) });

export interface ProofProviderOptions {
  urls: readonly string[];
  fetch: typeof fetch;
  /** Wait this long for one provider before also asking the next. */
  hedgeMs?: number;
  /** Give up on one provider's answer after this long. */
  timeoutMs?: number;
}

/** Batches smaller than this aren't worth splitting. */
const SPLIT_MIN = 4;

export function createProofProvider(opts: ProofProviderOptions): ProofProvider & { call(method: string, params: unknown[]): Promise<unknown> } {
  const hedgeMs = opts.hedgeMs ?? 4_000;
  const timeoutMs = opts.timeoutMs ?? 20_000;
  if (!opts.urls.length) throw new Error("No proof provider is configured.");

  async function send(url: string, calls: { method: string; params: unknown[] }[]): Promise<unknown[]> {
    const response = await opts.fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(calls.map((c, id) => ({ jsonrpc: "2.0", id, method: c.method, params: c.params }))),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) throw new Error(`The proof provider answered HTTP ${response.status}.`);
    const parsed = answerSchema.safeParse(await response.json());
    if (!parsed.success) throw new Error("The proof provider's answer is not a JSON-RPC batch.");
    const byId = new Map(parsed.data.map((a) => [a.id, a]));
    return calls.map((c, id) => {
      const a = byId.get(id);
      if (!a || a.error || a.result === undefined) {
        const detail = a?.error?.message ? `: ${a.error.message}` : ".";
        throw new Error(`The proof provider could not answer ${c.method}${detail}`);
      }
      return a.result;
    });
  }

  /** Providers in order; the next one joins after hedgeMs or as soon as one fails. */
  function hedged(calls: { method: string; params: unknown[] }[]): Promise<unknown[]> {
    return new Promise((resolve, reject) => {
      let next = 0;
      let running = 0;
      let done = false;
      let lastError: unknown;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const launch = () => {
        clearTimeout(timer);
        if (done || next >= opts.urls.length) {
          if (!done && running === 0) reject(lastError);
          return;
        }
        const url = opts.urls[next++]!;
        running++;
        timer = setTimeout(launch, hedgeMs);
        send(url, calls).then(
          (answers) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            resolve(answers);
          },
          (e: unknown) => {
            running--;
            lastError = e;
            if (!done) launch();
          },
        );
      };
      launch();
    });
  }

  return {
    // A larger batch goes as two requests in parallel to the same provider, on the same circuit
    // (measured over Tor: ~2.4 s instead of ~2.9 s for a quote's ten proofs). The provider sees exactly
    // what one request would show it. Each part still falls back to the next provider on its own.
    async batch(calls) {
      if (calls.length < SPLIT_MIN) return hedged(calls);
      const chunks = [0, 1].map((p) => calls.map((c, i) => ({ c, i })).filter((x) => x.i % 2 === p));
      const answers = await Promise.all(chunks.map((chunk) => hedged(chunk.map((x) => x.c))));
      const out: unknown[] = new Array(calls.length);
      chunks.forEach((chunk, p) => chunk.forEach((x, j) => (out[x.i] = answers[p]![j])));
      return out;
    },
    call: async (method, params) => (await hedged([{ method, params }]))[0],
    async accessList(call, block: Hex) {
      const [answer] = await hedged([{ method: "eth_createAccessList", params: [call, block] }]);
      return accessListSchema.parse(answer).accessList;
    },
  };
}
