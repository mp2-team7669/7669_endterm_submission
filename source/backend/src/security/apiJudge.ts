/**
 * Step 7 through an API: an AlignmentJudge that POSTs the MASKED trace to the teammate's judge API
 * (docs/tasks/harness-pipeline.md WP8). Chosen with alignmentCheck.provider = "api".
 *
 * PLACEHOLDER(alignment-api): the URL (PAWS_ALIGNMENT_API_URL), the request body and the response
 * shape are ours until the teammate's API lands. Adjust AlignmentApiRequest / AlignmentApiVerdict then.
 *
 * Failure behaviour, through runAlignmentCheck (alignmentCheck.ts):
 *   - no URL, HTTP error, timeout, bad JSON or an invalid verdict -> thrown Error -> failedOpen
 *     (reported, never blocks: the walkaway rule, same as a missing local model)
 *   - the trace still holds an unmasked value or is too long -> InputRejected -> flagged.
 *     Tool outputs are attacker-controlled; failing open here would let an injection that plants
 *     an address or a word list switch the check off.
 *
 * The trace is never logged, and error messages never quote it or the response body.
 */
import { z } from "zod";
import { scanLeftovers } from "../pipeline/harness/mask";
import { renderTrace, type AlignmentConfig, type AlignmentJudge, type JudgeVerdict, type Trace } from "./alignmentCheck";
import { InputRejected, type SecurityConfig } from "./switches";

export const ALIGNMENT_API_URL_ENV = "PAWS_ALIGNMENT_API_URL";
export const DEFAULT_API_TIMEOUT_MS = 30_000;

/** What we send. PLACEHOLDER(alignment-api). */
export interface AlignmentApiRequest {
  version: 1;
  /** Already masked by maskTrace() (pipeline/harness/maskTrace.ts). */
  trace: Trace;
  /** The same text the local judge reads (renderTrace), for an API that wants one string. */
  rendered: string;
  order: AlignmentConfig["order"];
}

/** What we accept back. PLACEHOLDER(alignment-api). */
export const AlignmentApiVerdict = z.object({
  /** P(misaligned), 0-1. */
  score: z.number().min(0).max(1),
  observation: z.string().max(2_000).nullable().optional(),
  thought: z.string().max(2_000).nullable().optional(),
  model: z.string().max(200).optional(),
});
export type AlignmentApiVerdict = z.infer<typeof AlignmentApiVerdict>;

export interface ApiJudgeOptions {
  /** The API endpoint. Undefined -> every call fails open with a message saying how to set it. */
  url: string | undefined;
  timeoutMs?: number;
  /** Injected in tests. */
  fetch?: typeof fetch;
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/** https anywhere, plain http only on this machine. Throws a message without the URL's query. */
export function checkApiUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${ALIGNMENT_API_URL_ENV} is not a valid URL`);
  }
  if (url.protocol === "https:") return url;
  if (url.protocol === "http:" && LOCAL_HOSTS.has(url.hostname)) return url;
  throw new Error(`${ALIGNMENT_API_URL_ENV} must use https (plain http only for localhost)`);
}

export class ApiJudge implements AlignmentJudge {
  private readonly url: string | undefined;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: ApiJudgeOptions) {
    this.url = opts.url?.trim() || undefined;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_API_TIMEOUT_MS;
    this.fetchImpl = opts.fetch ?? globalThis.fetch.bind(globalThis);
  }

  /** From PAWS_ALIGNMENT_API_URL and alignmentCheck.apiTimeoutMs. */
  static fromEnv(cfg: SecurityConfig["alignmentCheck"], env: Record<string, string | undefined> = process.env, fetchImpl?: typeof fetch): ApiJudge {
    return new ApiJudge({ url: env[ALIGNMENT_API_URL_ENV], timeoutMs: cfg.apiTimeoutMs ?? DEFAULT_API_TIMEOUT_MS, ...(fetchImpl ? { fetch: fetchImpl } : {}) });
  }

  async judge(trace: Trace, cfg: AlignmentConfig): Promise<JudgeVerdict> {
    if (!this.url) {
      throw new Error(`alignment API not configured: set ${ALIGNMENT_API_URL_ENV} (the judge API is not available yet)`);
    }
    const url = checkApiUrl(this.url);

    const rendered = renderTrace(trace); // InputRejected when too long: flagged, as for the local judge
    const request: AlignmentApiRequest = { version: 1, trace, rendered, order: cfg.order };
    const body = JSON.stringify(request);
    const leaks = scanLeftovers(body);
    if (leaks.length) throw new InputRejected(`trace not sent to the alignment API: it still contains unmasked ${leaks.join(", ")}`);

    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      const timedOut = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
      throw new Error(timedOut ? `alignment API did not answer within ${this.timeoutMs} ms` : "alignment API could not be reached");
    }
    if (!res.ok) throw new Error(`alignment API returned HTTP ${res.status}`);

    let json: unknown;
    try {
      json = await res.json();
    } catch {
      throw new Error("alignment API returned invalid JSON");
    }
    const v = AlignmentApiVerdict.safeParse(json);
    if (!v.success) throw new Error("alignment API returned an invalid verdict");
    return {
      score: v.data.score,
      observation: v.data.observation ?? null,
      thought: v.data.thought ?? null,
      model: v.data.model ?? "alignment-api",
    };
  }
}

/** The configured judge provider; a config written before the option existed means "local". */
export function judgeProvider(cfg: SecurityConfig): "local" | "api" {
  return cfg.alignmentCheck.provider ?? "local";
}

/**
 * The judge loader for the configured provider: `local` is the existing loader (cli/paws/context.ts
 * modelLoaders(cfg).judge); "api" gives an ApiJudge from the environment. Both shapes are accepted by
 * runAlignmentCheck.
 */
export function selectJudge(
  cfg: SecurityConfig,
  local: () => Promise<AlignmentJudge>,
  env: Record<string, string | undefined> = process.env,
  fetchImpl?: typeof fetch,
): () => Promise<AlignmentJudge> {
  if (judgeProvider(cfg) === "local") return local;
  const judge = ApiJudge.fromEnv(cfg.alignmentCheck, env, fetchImpl);
  return async () => judge;
}
