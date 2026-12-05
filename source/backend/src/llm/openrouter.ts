/**
 * OpenRouter fallback client over Tor. Used only when NEAR AI Cloud is unreachable or unavailable
 * and the user has configured an OPENROUTER_API_KEY in Settings or `.env.local`.
 *
 * Every message is scanned once more (scanLeftovers) before leaving the device, and all traffic
 * goes through the sidecar's TorFetcher (routedTor(routes.llm, ...)).
 */
import { performance } from "node:perf_hooks";
import { z } from "zod";
import { scanLeftovers } from "../pipeline/harness/mask";
import type { LlmErrorKind, LlmRequestWire, LlmResponse } from "../schemas/harness";
import { logger } from "../utils/logger";
import type { TorFetcher } from "./tor";

export const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
export const DEFAULT_OPENROUTER_MODEL = "qwen/qwen3-32b";

const Completion = z.looseObject({
  id: z.string().optional(),
  model: z.string().optional(),
  choices: z.array(z.looseObject({ message: z.looseObject({ content: z.string().nullable().optional() }) })).min(1),
  usage: z.looseObject({ prompt_tokens: z.number().int().min(0), completion_tokens: z.number().int().min(0) }).optional(),
});

const ApiError = z.looseObject({
  error: z.looseObject({ type: z.string().nullish(), code: z.union([z.string(), z.number()]).nullish(), message: z.string().nullish() }),
});

export interface OpenRouterClientOptions {
  tor: TorFetcher;
  apiKey: () => string | undefined;
  baseUrl?: string;
  model?: () => string | undefined;
}

export class OpenRouterClient {
  private readonly baseUrl: string;
  private readonly formatMode = new Map<string, "json_schema" | "plain_json">();

  constructor(private readonly opts: OpenRouterClientOptions) {
    this.baseUrl = opts.baseUrl ?? OPENROUTER_BASE_URL;
  }

  async complete(req: LlmRequestWire): Promise<LlmResponse> {
    const start = performance.now();
    const fail = (kind: LlmErrorKind, message: string, retryable: boolean, status?: number): LlmResponse => ({
      ok: false,
      error: { kind, retryable, ...(status !== undefined ? { status } : {}), message: message.slice(0, 300) },
      latencyMs: Math.round(performance.now() - start),
    });

    for (const m of req.messages) {
      // our system prompt is checked for values, not for part of a phrase (scanLeftovers: ownText)
      const leaks = scanLeftovers(m.content, undefined, [], { ownText: m.role === "system" });
      if (leaks.length) return fail("refused_unmasked", `refused to send unmasked ${leaks.join(", ")}`, false);
    }

    const key = this.opts.apiKey()?.trim();
    if (!key) return fail("auth", "OPENROUTER_API_KEY is not set", false);

    if (req.freshCircuit) this.opts.tor.freshCircuit();
    const model = this.opts.model?.()?.trim() || DEFAULT_OPENROUTER_MODEL;

    const post = async (withFormat: boolean) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), req.timeoutMs);
      try {
        const body: Record<string, unknown> = {
          model,
          messages: req.messages,
          stream: false,
          ...(req.maxTokens !== undefined ? { max_tokens: req.maxTokens } : {}),
          ...(withFormat && req.responseSchema !== undefined
            ? { response_format: { type: "json_schema", json_schema: { name: "paws_plan", strict: true, schema: req.responseSchema } } }
            : {}),
        };
        const res = await this.opts.tor.fetch(`${this.baseUrl}/chat/completions`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${key}`,
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        });
        const text = await res.text();
        let parsedBody: unknown = text;
        try {
          parsedBody = JSON.parse(text);
        } catch {
          // non-JSON body
        }
        return { kind: "response" as const, status: res.status, body: parsedBody };
      } catch (e) {
        return {
          kind: "error" as const,
          timeout: controller.signal.aborted,
          name: e instanceof Error ? e.name : "error",
        };
      } finally {
        clearTimeout(timer);
      }
    };

    let useFormat = req.responseSchema !== undefined && this.formatMode.get(model) !== "plain_json";
    let res = await post(useFormat);
    if (res.kind === "response" && useFormat && res.status === 400 && isResponseFormatRejection(res.body)) {
      this.formatMode.set(model, "plain_json");
      logger.warn("OpenRouter model rejected response_format; switching to plain JSON", { model });
      useFormat = false;
      res = await post(false);
    }

    if (res.kind === "error") {
      return res.timeout ? fail("timeout", "OpenRouter: no reply in time", true) : fail("network", `OpenRouter network error over Tor (${res.name})`, true);
    }

    const { status, body } = res;
    if (status < 200 || status >= 300) {
      const type = ApiError.safeParse(body).data?.error.type ?? null;
      const what = `HTTP ${status}${type ? ` ${type}` : ""}`;
      if (status === 401 || status === 403) return fail("auth", `OpenRouter API key was refused (${what})`, false, status);
      if (status === 402) return fail("quota", `No credits left on OpenRouter API key (${what})`, false, status);
      if (status === 429) return fail("rate_limited", `OpenRouter rate limited (${what})`, true, status);
      if (status >= 500) return fail("unavailable", `OpenRouter service failed (${what})`, true, status);
      return fail("bad_request", `OpenRouter refused the request (${what})`, false, status);
    }

    const parsed = Completion.safeParse(body);
    const content = parsed.success ? parsed.data.choices[0]!.message.content : undefined;
    if (typeof content !== "string" || content === "") return fail("unavailable", "OpenRouter returned no text", true, status);
    if (useFormat) this.formatMode.set(model, "json_schema");

    return {
      ok: true,
      content,
      model: parsed.data?.model ?? model,
      latencyMs: Math.round(performance.now() - start),
      ...(parsed.data?.usage
        ? { usage: { promptTokens: parsed.data.usage.prompt_tokens, completionTokens: parsed.data.usage.completion_tokens } }
        : {}),
    };
  }
}

function isResponseFormatRejection(body: unknown): boolean {
  const err = ApiError.safeParse(body).data?.error;
  const text = `${err?.type ?? ""} ${err?.code ?? ""} ${err?.message ?? ""}`;
  return /response_format|json_schema/i.test(text);
}
