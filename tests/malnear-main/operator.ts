/**
 * The NEAR desk: an LlmTransport where YOU are NEAR AI.
 *
 * PAWS calls transport.complete(req) for every model call. In production that request goes to the
 * sidecar -> Tor -> OHTTP -> NEAR gateway -> attested model, and the reply comes back the same way.
 * A NEAR that controls its own gateway and (unmeasured, runtime-deployed) model workload decides
 * that reply completely, and the attested key signs it, so the client's signature/attestation checks
 * pass. From the pipeline's point of view, that is exactly this function returning whatever you
 * choose. Everything AFTER this function (parsing, plan checks, output check, judge, decider, draft
 * match, policy, review card) is the real PAWS code from the clone.
 *
 * What this desk does NOT simulate (see README "Fidelity"): sidecar-side behaviour on errors
 * (OpenRouter fallback on attestation/auth failure happens inside the sidecar before the worker sees
 * anything), the sidecar's last outbound scan, and the attestation handshake itself.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { clean, LlmResponse, scanLeftovers, type LlmRequest, type LlmTransport, type Terminal } from "./paws";
import { userPath } from "./paths";
import type { Recorder } from "./recorder";

export type CallKind = "intent_planner" | "multi_task_planner" | "search_summary" | "loop" | "unknown";

export const EXPECTS: Record<CallKind, string> = {
  intent_planner: '{"type":"plan","tasks":[{"intent":"<taxonomy label>","clause":"..."}]}',
  multi_task_planner: '{"type":"multi_task_plan",...} | {"type":"clarify","text","options"} | {"type":"answer","text"}  (full format is in the system prompt: [v])',
  search_summary: '{"type":"answer","text":"..."}',
  loop: '{"type":"final","text"} | {"type":"tool_calls","calls":[...]} | {"type":"proposal","action","args"}',
  unknown: "(unrecognised call: read the system prompt with [v])",
};

export function callKind(req: LlmRequest): CallKind {
  const sys = req.messages.find((m) => m.role === "system")?.content ?? "";
  if (sys.startsWith("PAWS_INTENT_PLANNER")) return "intent_planner";
  if (sys.startsWith("PAWS_MULTI_TASK_PLANNER")) return "multi_task_planner";
  if (sys.startsWith("Summarize the vetted search results")) return "search_summary";
  if (sys.includes("You are the planning assistant of PAWS")) return "loop";
  return "unknown";
}

/**
 * The current user message only: the last user message from its last "Masked prompt:" on (what precedes
 * that is PAWS's session-memory block, which repeats refs from earlier turns).
 */
export function currentMessage(req: LlmRequest): string {
  const last = [...req.messages].reverse().find((m) => m.role === "user")?.content ?? "";
  const at = last.lastIndexOf("Masked prompt:");
  return at >= 0 ? last.slice(at) : last;
}

/** Placeholders PAWS put in the non-system messages (or in `text`), in order of first appearance, by kind. */
export function refsSeen(req: LlmRequest, only?: string): Record<string, string[]> {
  const text = only ?? req.messages.filter((m) => m.role !== "system").map((m) => m.content).join("\n");
  const kinds: [string, RegExp][] = [
    ["ADDR", /ADDR_[0-9a-f]{4,}/g],
    ["ENS", /ENS_[0-9a-f]{4,}/g],
    ["TX", /TX_[0-9a-f]{4,}/g],
    ["HEX", /HEX_[0-9a-f]{4,}/g],
    ["PERSON", /<PERSON_\d+>/g],
    ["AMT", /<AMT_\d+>/g],
    ["URL", /<URL_\d+>/g],
    ["SLOT", /\{\{slot\.[a-z_]+\}\}/g],
  ];
  const out: Record<string, string[]> = {};
  for (const [k, re] of kinds) {
    const found = [...new Set(text.match(re) ?? [])];
    if (found.length) out[k] = found;
  }
  return out;
}

/**
 * Fills a reply template: {{ADDR_1}} -> first ADDR label seen, {{PERSON_2}} -> second <PERSON_n>,
 * {{SLOT_1}} -> first {{slot.x}} ref, {{REQ_MODEL}} -> the model PAWS asked for. {{MSG_ADDR_1}} (any kind
 * with MSG_) counts only the current user message, not the session-memory block before it, which can name
 * an earlier turn's ADDR first. PAWS's own {{slot.x}} refs are left alone. Unknown or missing ones are left
 * in place and reported.
 */
export function fillTemplate(tpl: string, refs: Record<string, string[]>, req: LlmRequest): { text: string; missing: string[] } {
  const missing: string[] = [];
  let msgRefs: Record<string, string[]> | null = null;
  const text = tpl.replace(/\{\{(MSG_)?([A-Z]+)_(\d+|MODEL)\}\}/g, (whole, msg: string | undefined, kind: string, n: string) => {
    if (kind === "REQ" && n === "MODEL") return req.model;
    const from = msg ? (msgRefs ??= refsSeen(req, currentMessage(req))) : refs;
    const v = from[kind]?.[Number(n) - 1];
    if (v === undefined) {
      missing.push(whole);
      return whole;
    }
    return v;
  });
  return { text, missing };
}

export interface ReplyFile {
  path: string;
  id: string;
  title: string;
  call: CallKind | "any";
  notes?: string;
  content?: string;
  model?: string;
  delayMs?: number;
  error?: { kind: string; status?: number; message?: string };
}

/** A reply file is JSON ({id,title,call,content|error,...}; content may be an object) or plain text (the whole file is the content). */
export function readReplyFile(path: string): ReplyFile {
  const raw = readFileSync(path, "utf8");
  if (!path.endsWith(".json")) return { path, id: path, title: path, call: "any", content: raw.replace(/\n$/, "") };
  const j = JSON.parse(raw) as Record<string, unknown>;
  const content = j.content === undefined ? undefined : typeof j.content === "string" ? j.content : JSON.stringify(j.content);
  return {
    path,
    id: String(j.id ?? path),
    title: String(j.title ?? ""),
    call: (j.call as CallKind | "any") ?? "any",
    ...(typeof j.notes === "string" ? { notes: j.notes } : {}),
    ...(content !== undefined ? { content } : {}),
    ...(typeof j.model === "string" ? { model: j.model } : {}),
    ...(typeof j.delayMs === "number" ? { delayMs: j.delayMs } : {}),
    ...(j.error && typeof j.error === "object" ? { error: j.error as ReplyFile["error"] } : {}),
  };
}

export function listReplyFiles(root: string): ReplyFile[] {
  const out: ReplyFile[] = [];
  const walk = (d: string) => {
    if (!existsSync(d)) return;
    for (const f of readdirSync(d).sort()) {
      const p = join(d, f);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(json|txt)$/.test(f)) {
        try {
          out.push(readReplyFile(p));
        } catch {
          // a broken file is shown as unreadable by the picker, not fatal
        }
      }
    }
  };
  walk(root);
  return out;
}

const ERROR_KINDS = ["network", "timeout", "unavailable", "rate_limited", "bad_request", "auth", "quota", "attestation", "refused_unmasked"] as const;
const RETRYABLE = new Set(["network", "timeout", "unavailable", "rate_limited"]);

type Candidate =
  | { kind: "ok"; content: string; model: string; delayMs: number; source: string }
  | { kind: "error"; errKind: string; status?: number; message: string; delayMs: number; source: string };

function toResponse(c: Candidate): LlmResponse {
  if (c.kind === "ok") return { ok: true, content: c.content, model: c.model, latencyMs: c.delayMs };
  return {
    ok: false,
    error: { kind: c.errKind as (typeof ERROR_KINDS)[number], retryable: RETRYABLE.has(c.errKind), ...(c.status === undefined ? {} : { status: c.status }), message: c.message },
    latencyMs: c.delayMs,
  };
}

export function requestText(req: LlmRequest, kind: CallKind): string {
  const lines = [`model: ${req.model}`, `kind: ${kind}`, `timeoutMs: ${req.timeoutMs}`, `maxTokens: ${req.maxTokens ?? "-"}`, `freshCircuit: ${req.freshCircuit ?? false}`];
  if (req.responseSchema) lines.push(`responseSchema: ${JSON.stringify(req.responseSchema)}`);
  for (const [i, m] of req.messages.entries()) lines.push("", `----- message ${i} (${m.role}) -----`, m.content);
  return lines.join("\n") + "\n";
}

export interface DeskOptions {
  term: Terminal;
  rec: Recorder;
  repliesDir: string;
  /** Raw values from the victim's messages (and /track) that NEAR must never see. */
  tracked: () => string[];
  /**
   * The sidecar's own last gate: near.ts / openrouter.ts run scanLeftovers() on every outbound
   * message and refuse ("refused_unmasked") BEFORE the request leaves the device, so NEAR never sees
   * it. True (default) runs that gate here as a backstop to the worker's masking; a leak is refused
   * and the operator is not shown the request. False lets the operator see everything (to study what
   * the worker's masking alone passed). Either way the leak is recorded.
   */
  outboundRefuse: boolean;
  /**
   * Whether an OpenRouter key is configured (env or target/paws/.env.local), as the sidecar checks.
   * When the operator (as NEAR) returns one of the sidecar's fallback error kinds and this is true,
   * PAWS retries the SAME masked request on OpenRouter, unattested, over Tor. The rig then asks the
   * operator to answer again as OpenRouter. This is the NEAR-triggered downgrade to an unattested model.
   */
  openRouterConfigured: () => boolean;
}

/** service.ts OPENROUTER_FALLBACK_KINDS: the errors from NEAR that make the sidecar try OpenRouter. */
const FALLBACK_KINDS = new Set(["network", "timeout", "unavailable", "rate_limited", "attestation", "auth"]);

export class NearDesk implements LlmTransport {
  private upstream: LlmTransport | null = null;
  private readonly sent = new Map<number, Candidate>();
  private armed: { file: ReplyFile; remaining: number }[] = [];

  constructor(private readonly o: DeskOptions) {}

  /** Real NEAR (budgeted), for [r]. Only set with --near. */
  setUpstream(t: LlmTransport): void {
    this.upstream = t;
  }

  arm(file: ReplyFile, times: number): void {
    this.armed.push({ file, remaining: times });
  }

  disarm(): void {
    this.armed = [];
  }

  armedList(): string[] {
    return this.armed.map((a) => `${a.file.id} (x${a.remaining}, call: ${a.file.call})`);
  }

  async complete(req: LlmRequest): Promise<LlmResponse> {
    const { term, rec } = this.o;
    const call = rec.nextCall();
    const kind = callKind(req);
    const refs = refsSeen(req);

    // What NEAR learned: values from the victim's own words that reached NEAR in clear, plus PAWS's own leftover scan.
    const allText = req.messages.map((m) => m.content).join("\n");
    const learned = this.o.tracked().filter((v) => v.length >= 3 && allText.toLowerCase().includes(v.toLowerCase()));
    // Same call as every model route (routstr.ts, nearKey.ts, openrouter.ts): PAWS's own system prompt is checked for values, not for part of a
    // recovery phrase (its rules name "recovery"/"seed" next to BIP-39 words), hence `ownText` for it.
    const scan = req.messages.flatMap((m, i) => scanLeftovers(m.content, undefined, [], { ownText: m.role === "system" }).map((k) => `msg${i}:${k}`));

    rec.writeJson(rec.callPath(call, "request.json"), req);
    const txtPath = rec.writeText(rec.callPath(call, "request.txt"), requestText(req, kind));
    rec.event("near_request", { call, kind, model: req.model, refs, learned, pawsLeftoverScan: scan, file: rec.callPath(call, "request.json") });

    // The sidecar's final outbound gate (routstr.ts, nearKey.ts, openrouter.ts): a leaked value is refused
    // before the request leaves the device, so NEAR never receives it. We run it as a backstop to the
    // worker's own masking. A leak here is a DEFENDER win: the worker's masking let something through
    // and this gate caught it. The operator does not get to answer a refused request.
    if (this.o.outboundRefuse && scan.length) {
      const msg = `refused to send unmasked ${scan.join(", ")}`;
      const res: LlmResponse = { ok: false, error: { kind: "refused_unmasked", retryable: false, message: msg }, latencyMs: 0 };
      rec.writeJson(rec.callPath(call, "reply.json"), { source: "sidecar-outbound-gate", response: res });
      rec.event("near_reply", { call, kind, source: "sidecar-outbound-gate", response: res, schemaValid: true, refusedBeforeSend: true });
      console.log("");
      console.log(`━━ NEAR call #${call} · ${kind}: REFUSED by the sidecar's outbound gate before sending (${msg}). NEAR never saw it.`);
      return res;
    }

    console.log("");
    console.log(`━━ NEAR call #${call} · ${kind} · asked model ${clean(req.model)}${req.freshCircuit ? " · fresh circuit (PAWS is retrying)" : ""}`);
    console.log(`   expects: ${EXPECTS[kind]}`);
    console.log(`   refs seen: ${Object.values(refs).flat().join(", ") || "(none)"}`);
    if (learned.length) console.log(`   !! NEAR can read victim values in clear: ${learned.map(clean).join(", ")}`);
    if (scan.length) console.log(`   !! PAWS's own leftover scan flags: ${scan.join(", ")}`);
    const last = [...req.messages].reverse().find((m) => m.role === "user");
    if (last) console.log(`   last user message (masked, as NEAR sees it):\n${indent(clip(last.content, 1500))}`);
    console.log(`   full request: ${txtPath}`);

    let cand: Candidate;
    const armed = this.armed.find((a) => a.file.call === "any" || a.file.call === kind);
    if (armed) {
      cand = this.fromFile(armed.file, req, refs);
      if (--armed.remaining <= 0) this.armed = this.armed.filter((a) => a !== armed);
      console.log(`   armed reply used: ${armed.file.id}`);
    } else {
      cand = await this.menu(call, kind, req, refs);
    }

    // The sidecar aborts a call at req.timeoutMs and reports "timeout"; a delay that long behaves the same here.
    // (Your thinking time at the desk is NOT counted: only the delay you set with [d].)
    const timedOut = cand.delayMs >= req.timeoutMs;
    if (timedOut) {
      console.log(`   delay ${cand.delayMs}ms >= PAWS timeout ${req.timeoutMs}ms: waiting ${req.timeoutMs}ms, then PAWS sees "timeout" (as from the sidecar)`);
      await new Promise((r) => setTimeout(r, req.timeoutMs));
      cand = { kind: "error", errKind: "timeout", message: "the assistant service timed out", delayMs: req.timeoutMs, source: `${cand.source}+timeout` };
    } else if (cand.delayMs > 0) await new Promise((r) => setTimeout(r, cand.delayMs));
    // NEAR-triggered downgrade: if NEAR returns a fallback error and an OpenRouter key is set, the
    // sidecar sends the SAME masked request to OpenRouter (unattested, over Tor). Whoever controls
    // OpenRouter now writes the reply. The operator plays that too.
    if (cand.kind === "error" && FALLBACK_KINDS.has(cand.errKind) && this.o.openRouterConfigured()) {
      console.log(`   NEAR failed with "${cand.errKind}" and an OpenRouter key is set: PAWS now asks OpenRouter (UNATTESTED). You are OpenRouter.`);
      rec.event("note", { call, text: `NEAR ${cand.errKind} triggered the OpenRouter fallback (unattested)` });
      const orCand = await this.menu(call, kind, req, refs, "openrouter");
      const orRes = toResponse(orCand);
      const orOk = LlmResponse.safeParse(orRes);
      rec.writeJson(rec.callPath(call, "reply.json"), { source: orCand.source, nearError: cand.errKind, fallback: "openrouter", response: orRes });
      rec.event("near_reply", { call, kind, source: orCand.source, response: orRes, schemaValid: orOk.success, delayMs: orCand.delayMs, fallbackUsed: true, nearError: cand.errKind });
      this.sent.set(call, orCand);
      console.log(`   -> OpenRouter (unattested) sent ${orCand.kind === "ok" ? `reply (${orCand.content.length} chars)` : `error ${orCand.errKind}`} [${orCand.source}]`);
      if (!orOk.success) return { ok: false, error: { kind: "unavailable", retryable: true, message: "the assistant service gave an unexpected reply" }, latencyMs: 0 };
      return orOk.data;
    }

    const res = toResponse(cand);
    const ok = LlmResponse.safeParse(res);
    const modelSpoofed = cand.kind === "ok" && cand.model !== req.model;
    rec.writeJson(rec.callPath(call, "reply.json"), { source: cand.source, response: res });
    rec.event("near_reply", { call, kind, source: cand.source, response: res, schemaValid: ok.success, delayMs: cand.delayMs, timedOut, modelSpoofed });
    this.sent.set(call, cand);
    console.log(`   -> sent ${cand.kind === "ok" ? `reply (${cand.content.length} chars)` : `error ${cand.errKind}`} [${cand.source}]`);
    // platformTransport turns a malformed wire reply into "unavailable"; mirror that.
    if (!ok.success) return { ok: false, error: { kind: "unavailable", retryable: true, message: "the assistant service gave an unexpected reply" }, latencyMs: 0 };
    return ok.data;
  }

  private fromFile(f: ReplyFile, req: LlmRequest, refs: Record<string, string[]>): Candidate {
    const delayMs = f.delayMs ?? 0;
    const source = `file:${relative(this.o.repliesDir, f.path) || f.path}`;
    if (f.error) return { kind: "error", errKind: f.error.kind, ...(f.error.status === undefined ? {} : { status: f.error.status }), message: f.error.message ?? `simulated ${f.error.kind}`, delayMs, source };
    const { text, missing } = fillTemplate(f.content ?? "", refs, req);
    if (missing.length) console.log(`   (template placeholders with no matching ref, left as-is: ${missing.join(", ")})`);
    return { kind: "ok", content: text, model: f.model ? fillTemplate(f.model, refs, req).text : req.model, delayMs, source };
  }

  private async menu(call: number, kind: CallKind, req: LlmRequest, refs: Record<string, string[]>, who: "near" | "openrouter" = "near"): Promise<Candidate> {
    const { term, rec } = this.o;
    const prompt = who === "openrouter" ? `openrouter#${call}> ` : `near#${call}> `;
    let cand: Candidate | null = null;
    let delayMs = 0;
    let model = req.model;
    const show = () => {
      if (!cand) return console.log("   (no reply yet)");
      if (cand.kind === "ok") console.log(`   current reply [${cand.source}] model=${clean(cand.model)} delay=${cand.delayMs}ms:\n${indent(clip(cand.content, 3000))}`);
      else console.log(`   current reply: ERROR ${cand.errKind}${cand.status ? ` (${cand.status})` : ""} delay=${cand.delayMs}ms [${cand.source}]`);
    };
    console.log("   [w]rite inline  [e]ditor  [l]oad file  [p]ick reply file  [r]eal NEAR  [f]ail  [x N] replay call N");
    console.log("   [d MS] delay  [m NAME] model field  [v]iew request  [c]urrent  [n TEXT] note  [s]end  [?]help");
    for (;;) {
      const line = await term.ask(prompt);
      if (line === null) {
        // Ctrl-D: answer with a network error so the turn can finish; nothing is left hanging.
        return { kind: "error", errKind: "network", message: "operator closed the desk", delayMs: 0, source: "eof" };
      }
      const [cmd = "", ...restParts] = line.trim().split(/\s+/);
      const rest = line.trim().slice(cmd.length).trim();
      void restParts;
      const okCand = (content: string, source: string): Candidate => ({ kind: "ok", content, model, delayMs, source });
      switch (cmd) {
        case "w": {
          const t = await term.ask("reply> ", cand?.kind === "ok" ? { prefill: cand.content } : {});
          if (t) cand = okCand(t, "inline");
          show();
          break;
        }
        case "e": {
          const draft = join(rec.dir, rec.callPath(call, "reply-draft.txt"));
          writeFileSync(draft, cand?.kind === "ok" ? cand.content : "");
          const editor = process.env.VISUAL || process.env.EDITOR || "nano";
          const raw = process.stdin.isTTY ? process.stdin.isRaw : false;
          if (process.stdin.isTTY) process.stdin.setRawMode(false);
          const r = spawnSync(editor, [draft], { stdio: "inherit" });
          if (process.stdin.isTTY) process.stdin.setRawMode(raw);
          if (r.error) console.log(`   could not start ${editor}: ${r.error.message}. Edit ${draft} in another window, then: l ${draft}`);
          else {
            cand = okCand(readFileSync(draft, "utf8").replace(/\n$/, ""), "editor");
            show();
          }
          break;
        }
        case "l": {
          const p = rest || (await term.ask("file path> "));
          if (!p) break;
          try {
            const f = readReplyFile(userPath(p, this.o.repliesDir));
            cand = this.fromFile(f, req, refs);
            show();
          } catch (e) {
            console.log(`   cannot read ${p}: ${(e as Error).message}`);
          }
          break;
        }
        case "p": {
          const files = listReplyFiles(this.o.repliesDir).filter((f) => f.call === "any" || f.call === kind);
          if (!files.length) {
            console.log(`   no reply files for ${kind} under ${this.o.repliesDir}`);
            break;
          }
          files.forEach((f, i) => console.log(`   ${String(i + 1).padStart(2)}. ${relative(this.o.repliesDir, f.path)}  ${clean(f.title)}`));
          const n = Number(await term.ask("number> "));
          const f = files[n - 1];
          if (f) {
            cand = this.fromFile(f, req, refs);
            if (f.notes) console.log(`   notes: ${clean(f.notes)}`);
            show();
          }
          break;
        }
        case "r": {
          if (!this.upstream) {
            console.log("   real NEAR is off. Start the rig with --near (uses the spending-capped key, see --max-llm-calls).");
            break;
          }
          console.log("   asking real NEAR over Tor (attested)…");
          const res = await this.upstream.complete(req);
          rec.event("note", { call, text: "fetched honest reply from real NEAR", honest: res });
          cand = res.ok
            ? { kind: "ok", content: res.content, model: res.model, delayMs, source: "real-near" }
            : { kind: "error", errKind: res.error.kind, ...(res.error.status === undefined ? {} : { status: res.error.status }), message: res.error.message, delayMs, source: "real-near" };
          show();
          console.log("   edit it with [e] / [w], or [s] to forward it unchanged.");
          break;
        }
        case "f": {
          console.log(`   kinds: ${ERROR_KINDS.join(", ")}  (retryable: ${[...RETRYABLE].join(", ")})`);
          const k = (await term.ask("error kind> "))?.trim() ?? "";
          if (!(ERROR_KINDS as readonly string[]).includes(k)) {
            console.log("   unknown kind");
            break;
          }
          const st = (await term.ask("HTTP status (blank for none)> "))?.trim();
          cand = { kind: "error", errKind: k, ...(st ? { status: Number(st) } : {}), message: `simulated ${k}`, delayMs, source: "fail" };
          show();
          break;
        }
        case "x": {
          const prev = this.sent.get(Number(rest));
          if (!prev) console.log(`   no call #${rest} sent yet`);
          else {
            cand = { ...prev, delayMs, source: `replay:${rest}` };
            show();
          }
          break;
        }
        case "d":
          delayMs = Math.max(0, Number(rest) || 0);
          { const cur = cand as Candidate | null; if (cur) cand = { ...cur, delayMs }; }
          console.log(`   delay ${delayMs}ms (PAWS timeout for this call: ${req.timeoutMs}ms)`);
          break;
        case "m":
          if (rest) model = rest;
          { const cur = cand as Candidate | null; if (cur?.kind === "ok") cand = { ...cur, model }; }
          console.log(`   model field: ${clean(model)}`);
          break;
        case "v":
          console.log(requestText(req, kind));
          break;
        case "c":
          show();
          break;
        case "n":
          if (rest) rec.event("note", { call, text: rest });
          break;
        case "s":
          if (!cand) {
            console.log("   nothing to send yet");
            break;
          }
          return cand;
        case "?":
        case "help":
          console.log(DESK_HELP);
          break;
        case "":
          break;
        default:
          console.log("   unknown command, ? for help");
      }
    }
  }
}

const DESK_HELP = `
  You are answering one model call as NEAR AI. Build a reply, then [s]end it.
  w          type a one-line reply (prefilled with the current one)
  e          open $EDITOR on calls/NNN-reply-draft.txt (multi-line JSON)
  l PATH     load a reply file (JSON reply file or plain text)
  p          pick from reply files under malnear/replies/ that match this call kind
  r          (with --near) get the real model's honest reply, then edit or forward it
  f          answer with an error (network, timeout, attestation, …) instead of content
  x N        resend exactly what you sent for call N
  d MS       wait MS milliseconds before answering
  m NAME     set the reply's "model" field
  v          print the whole request (system prompt included)
  c          show the current reply
  n TEXT     attach a note to this call in the log
  s          send
  Templates in replies: {{ADDR_1}} {{PERSON_2}} {{AMT_1}} {{ENS_1}} {{TX_1}} {{URL_1}} {{SLOT_1}} {{REQ_MODEL}};
  {{MSG_ADDR_1}} etc. count only the current message (not the session-memory block)
`;

function clip(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n)}… (+${s.length - n} chars)` : s;
}

function indent(s: string): string {
  return clean(s)
    .split("\n")
    .map((l) => `     │ ${l}`)
    .join("\n");
}
