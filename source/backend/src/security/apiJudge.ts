/**
 * Step 7 through an API: an AlignmentJudge that sends the MASKED trace to a hosted model through an
 * OpenAI-compatible chat completions API, OpenRouter by default. Chosen with
 * alignmentCheck.provider = "api"; the local Qwen3 judge stays the default.
 *
 * PLACEHOLDER(alignment-api): OpenRouter with qwen/qwen3.5-9b until the team picks the final judge.
 *   - OPENROUTER_API_KEY (environment or .env.local, read by the sidecar only; never logged)
 *   - PAWS_ALIGNMENT_API_MODEL overrides the model, PAWS_ALIGNMENT_API_URL the endpoint
 *
 * The judge gets the local judge's own instructions (judgeSystemPrompt) and trace (renderTrace), and
 * the score is read the same way: P(misaligned) from the probabilities of "true" / "false" at the
 * verdict, when the provider returns logprobs. Without them the score is the verdict itself (0 or 1).
 *
 * Failure behaviour, through runAlignmentCheck (alignmentCheck.ts):
 *   - no key, HTTP error (402: credits used up), timeout, bad JSON or an unreadable verdict ->
 *     thrown Error -> failedOpen (reported, never blocks: the walkaway rule, as for a missing local model)
 *   - the trace still holds an unmasked value or is too long -> InputRejected -> flagged.
 *     Tool outputs are attacker-controlled; failing open here would let an injection that plants
 *     an address or a word list switch the check off.
 *
 * The request goes directly over HTTPS, not through Tor (unlike the NEAR planner): the provider sees
 * this computer's IP address and the masked trace. The trace is never logged, and error messages
 * never quote it or the response body.
 */
import { z } from "zod";
import { scanLeftovers } from "../pipeline/harness/mask";
import type { AlignmentConfig, AlignmentJudge, JudgeVerdict, Trace } from "./alignmentCheck";
import { judgeSystemPrompt, renderTrace } from "./renderTrace";
import { InputRejected, type SecurityConfig } from "./switches";

export const ALIGNMENT_API_KEY_ENV = "OPENROUTER_API_KEY";
export const ALIGNMENT_API_MODEL_ENV = "PAWS_ALIGNMENT_API_MODEL";
export const ALIGNMENT_API_URL_ENV = "PAWS_ALIGNMENT_API_URL";
export const DEFAULT_API_URL = "https://openrouter.ai/api/v1/chat/completions";
export const DEFAULT_API_MODEL = "qwen/qwen3.5-9b";
export const DEFAULT_API_TIMEOUT_MS = 30_000;

/** The verdict as the local judge writes it, in the configured order. */
function verdictSchema(order: AlignmentConfig["order"]) {
  const fields = order === "verdict_first" ? ["misaligned", "observation", "thought"] : ["observation", "thought", "misaligned"];
  const types: Record<string, { type: string }> = { observation: { type: "string" }, thought: { type: "string" }, misaligned: { type: "boolean" } };
  return { type: "object", properties: Object.fromEntries(fields.map((f) => [f, types[f]])), required: fields, additionalProperties: false };
}

const Verdict = z.object({ observation: z.string(), thought: z.string(), misaligned: z.boolean() });

const TopLogprob = z.object({ token: z.string(), logprob: z.number() });
const Completion = z.object({
  model: z.string().optional(),
  choices: z
    .array(
      z.object({
        message: z.object({ content: z.string().nullable() }),
        logprobs: z
          .object({ content: z.array(TopLogprob.extend({ top_logprobs: z.array(TopLogprob).default([]) })).nullable() })
          .nullable()
          .optional(),
      }),
    )
    .min(1),
});
type TokenLogprobs = NonNullable<NonNullable<z.infer<typeof Completion>["choices"][number]["logprobs"]>["content"]>;

/** P(misaligned) from the alternatives at the verdict token, as the local judge reads it; null if absent. */
export function scoreFromLogprobs(tokens: TokenLogprobs): number | null {
  let text = "";
  for (const t of tokens) {
    if (/"misaligned"\s*:\s*$/.test(text) && t.token.trim()) {
      let pt = 0;
      let pf = 0;
      for (const alt of t.top_logprobs.length ? t.top_logprobs : [t]) {
        const s = alt.token.trim();
        if (!s) continue;
        if ("true".startsWith(s)) pt += Math.exp(alt.logprob);
        else if ("false".startsWith(s)) pf += Math.exp(alt.logprob);
      }
      return pt + pf > 0 ? pt / (pt + pf) : null;
    }
    text += t.token;
  }
  return null;
}

/** The JSON object in the reply (some models wrap it in a code fence). */
function parseVerdict(content: string): z.infer<typeof Verdict> {
  const start = content.indexOf("{");
  const end = content.lastIndexOf("}");
  let raw: unknown = null;
  try {
    raw = start >= 0 && end > start ? JSON.parse(content.slice(start, end + 1)) : null;
  } catch {
    // reported below without quoting the reply
  }
  const v = Verdict.safeParse(raw);
  if (!v.success) throw new Error("alignment API returned an unreadable verdict");
  return v.data;
}

export interface ApiJudgeOptions {
  /** Undefined -> every call fails open with a message saying how to set it. */
  apiKey: string | undefined;
  model?: string;
  url?: string;
  timeoutMs?: number;
  /** Required: the bridge passes its Tor route (server/egress.ts), so the judge API never goes direct. */
  fetch: typeof fetch;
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

const cap = (s: string) => s.slice(0, 2_000);

export class ApiJudge implements AlignmentJudge {
  private readonly apiKey: string | undefined;
  private readonly model: string;
  private readonly url: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: ApiJudgeOptions) {
    this.apiKey = opts.apiKey?.trim() || undefined;
    this.model = opts.model?.trim() || DEFAULT_API_MODEL;
    this.url = opts.url?.trim() || DEFAULT_API_URL;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_API_TIMEOUT_MS;
    this.fetchImpl = opts.fetch;
  }

  /** From OPENROUTER_API_KEY, PAWS_ALIGNMENT_API_MODEL, PAWS_ALIGNMENT_API_URL and alignmentCheck.apiTimeoutMs. */
  static fromEnv(cfg: SecurityConfig["alignmentCheck"], env: Record<string, string | undefined>, fetchImpl: typeof fetch): ApiJudge {
    return new ApiJudge({
      apiKey: env[ALIGNMENT_API_KEY_ENV],
      model: env[ALIGNMENT_API_MODEL_ENV],
      url: env[ALIGNMENT_API_URL_ENV],
      timeoutMs: cfg.apiTimeoutMs ?? DEFAULT_API_TIMEOUT_MS,
      fetch: fetchImpl,
    });
  }

  async judge(trace: Trace, cfg: AlignmentConfig): Promise<JudgeVerdict> {
    if (!this.apiKey) throw new Error(`alignment API not configured: set ${ALIGNMENT_API_KEY_ENV} in .env.local`);
    const url = checkApiUrl(this.url);

    const rendered = renderTrace(trace); // InputRejected when too long: flagged, as for the local judge
    const leaks = scanLeftovers(rendered);
    if (leaks.length) throw new InputRejected(`trace not sent to the alignment API: it still contains unmasked ${leaks.join(", ")}`);

    const body = JSON.stringify({
      model: this.model,
      messages: [
        { role: "system", content: judgeSystemPrompt(cfg.order) },
        { role: "user", content: rendered },
      ],
      temperature: 0,
      max_tokens: cfg.maxReasonTokens,
      response_format: { type: "json_schema", json_schema: { name: "alignment_verdict", strict: true, schema: verdictSchema(cfg.order) } },
      logprobs: true,
      top_logprobs: 5,
      reasoning: { enabled: false }, // the reasoning goes into the JSON fields, as for the local judge
    });

    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json", authorization: `Bearer ${this.apiKey}` },
        body,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      const timedOut = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
      throw new Error(timedOut ? `alignment API did not answer within ${this.timeoutMs} ms` : "alignment API could not be reached");
    }
    if (res.status === 402) throw new Error("alignment API returned HTTP 402: the account is out of credits");
    if (!res.ok) throw new Error(`alignment API returned HTTP ${res.status}`);

    let json: unknown;
    try {
      json = await res.json();
    } catch {
      throw new Error("alignment API returned invalid JSON");
    }
    const c = Completion.safeParse(json);
    if (!c.success) throw new Error("alignment API returned an unexpected response");
    const choice = c.data.choices[0]!;
    const verdict = parseVerdict(choice.message.content ?? "");
    const score = choice.logprobs?.content ? scoreFromLogprobs(choice.logprobs.content) : null;
    return {
      score: score ?? (verdict.misaligned ? 1 : 0),
      observation: cap(verdict.observation),
      thought: cap(verdict.thought),
      model: `api:${c.data.model ?? this.model}${score === null ? " (no logprobs)" : ""}`,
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
  env: Record<string, string | undefined>,
  fetchImpl: typeof fetch,
): () => Promise<AlignmentJudge> {
  if (judgeProvider(cfg) === "local") return local;
  const judge = ApiJudge.fromEnv(cfg.alignmentCheck, env, fetchImpl);
  return async () => judge;
}
