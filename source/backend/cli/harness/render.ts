/**
 * Printing harness results in the terminal: the reply, the review card, and (with --audit) every stage.
 *
 * Everything printed that did not come from this file (model text, token symbols, account labels,
 * sidecar errors) goes through clean() first: terminal escape sequences in untrusted text could
 * rewrite what is on screen (a different address on the review card), set the clipboard (OSC 52),
 * change the window title, or hide text. Bidi overrides could show an address reversed.
 */
import type { HarnessResponse, ReviewCard } from "../../src/schemas/harness";
import type { SigningReview_Serialize as SigningReview } from "../../src/platform/bindings";

// ESC/CSI/OSC/DCS sequences, then any remaining C0/C1 control (except \n and \t), then bidi controls.
const ESCAPES = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?|[PX^_][^\x1b]*(?:\x1b\\)?|[@-Z\\-_])/g;
const CONTROLS = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;
const BIDI = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** Untrusted text made safe to print: no escape sequences, no control characters, no bidi overrides. */
export function clean(text: unknown): string {
  return String(text).replace(ESCAPES, "").replace(CONTROLS, "").replace(BIDI, "");
}

/** SGR styling, only when stdout is a terminal (never into pipes or files). Style text after clean(). */
export const ansi = (code: string) => (s: string) => (process.stdout.isTTY ? `\x1b[${code}m${s}\x1b[0m` : s);
const BOLD = ansi("1");
const DIM = ansi("2");
const RED = ansi("31");
const YELLOW = ansi("33");

export function reviewLines(c: ReviewCard): [string, string][] {
  const rows: [string, string][] = [["Action", c.action === "send" ? "Send" : "Swap"]];
  if (c.recipient) rows.push(["To", `${c.recipient.name ? `${c.recipient.name} ` : ""}${c.recipient.address}  (${c.recipient.label})`]);
  rows.push(["Amount", `${c.amount} ${c.token}${c.fiatValue ? `  (${c.fiatValue})` : ""}`]);
  if (c.tokenOut) rows.push(["You get (expected)", c.expectedOut ?? c.tokenOut]);
  if (c.estimatedFee) rows.push(["Estimated fee", c.estimatedFee]);
  if (c.maxTotal) rows.push(["Maximum total", c.maxTotal]);
  for (const w of c.warnings) rows.push(["WARNING", w.message]);
  return rows;
}

export function printTable(title: string, rows: [string, string][]): void {
  const width = Math.max(...rows.map(([k]) => k.length));
  console.log(`\n${BOLD(`=== ${title} ===`)}`);
  for (const [k, v] of rows) console.log(`  ${(k === "WARNING" || k === "BLOCKED" ? (k === "BLOCKED" ? RED : YELLOW)(clean(k).padEnd(width)) : clean(k).padEnd(width))}  ${clean(v)}`);
}

/** Deterministic rows for Rust's Clear Signing review (reused across send, swap, batch & schedule CLIs). */
export function signingReviewLines(r: SigningReview): [string, string][] {
  const rows: [string, string][] = [
    ["Level", `${r.levelLabel} (${r.level})`],
    ["Summary", r.sentence.text],
    ["Touch ID / OS", r.osPrompt],
    ["From", r.from],
  ];
  if (r.to) rows.push(["To / Contract", r.details.contract ? `${r.details.contract.name} · ${r.details.contract.address}` : r.to]);
  rows.push(["Digest", r.digest]);
  if (r.youAsked) {
    if (r.youAsked.requestText) rows.push(["You asked", r.youAsked.requestText]);
    for (const m of r.youAsked.matches) {
      const src = m.callerSource ? ` [${m.callerSource}; ${m.verifiedByWallet ? "verified by wallet" : "unverified"}]` : "";
      rows.push([`Check ${m.field}`, `${m.summary}${src}`]);
    }
  }
  if (r.limits) {
    for (const item of r.limits.items) rows.push([r.limits.title, item]);
    if (r.limits.footer) rows.push(["Guarantee note", r.limits.footer]);
  }
  for (const e of r.effects) {
    const certainty = e.certainty === "exact" ? "exact" : e.certainty === "guaranteed_minimum" ? "guaranteed min" : "quoted (untrusted)";
    rows.push([`Effect (${e.asset})`, `${e.delta} [${certainty}] · ${e.note}`]);
  }
  if (r.scheduleDatesMs.length) {
    const shown = r.scheduleDatesMs
      .slice(0, 6)
      .map((ms) => (ms === null ? "?" : new Date(ms).toISOString().replace("T", " ").slice(0, 16) + " UTC"))
      .join(", ");
    rows.push(["Dates", r.scheduleDatesMs.length > 6 ? `${shown} (+${r.scheduleDatesMs.length - 6} more)` : shown]);
  }
  for (const note of r.context.notes) rows.push(["Context", note]);
  for (const f of r.details.fields) {
    rows.push([f.label, `${f.value} (${f.path}, ${f.format})${f.flagged ? " [!]" : ""}`]);
  }
  rows.push(["Max network fee", `${r.maxFeeEth} ETH (${r.maxFeeWei} wei)`]);
  for (const w of r.warnings) rows.push(["WARNING", w]);
  for (const b of r.blockReasons) rows.push(["BLOCKED", b]);
  return rows;
}

export function printSigningReview(r: SigningReview): void {
  const title = r.signable ? `CLEAR SIGNING REVIEW (${r.levelLabel})` : "CLEAR SIGNING REVIEW: BLOCKED";
  printTable(title, signingReviewLines(r));
}

export function printResponse(r: HarnessResponse, opts: { audit: boolean }): void {
  const tag = r.kind === "blocked" ? RED("[blocked]") : r.kind === "error" ? RED("[error]") : r.kind === "clarify" ? YELLOW("[question]") : DIM(`[${r.kind}]`);
  console.log(`\npaws ${tag} ${clean(r.text)}`);
  if (r.kind === "answer" && r.reminder) console.log(`     ${DIM(clean(r.reminder))}`);
  if (r.kind === "clarify" && r.options.length) console.log(`     options: ${r.options.map((o) => clean(o.prompt)).join(" | ")}`);
  if (r.kind === "draft") printTable(`REVIEW: "${r.review.button}"`, reviewLines(r.review));
  if (r.kind === "batch_draft") {
    for (const item of r.items) {
      printTable(`STEP ${item.index + 1}: ${item.label}`, reviewLines(item.review));
    }
    if (r.projectedSummary) console.log(`     ${DIM(clean(r.projectedSummary))}`);
  }
  if (r.kind === "gift") {
    const q = r.request;
    const rows: [string, string][] = [["Operation", q.op.replace("_", " ")]];
    if (q.op === "create") rows.push(["Amount", q.amount === null ? "(asked next)" : `${q.amount} ETH`], ["Protection", q.protect === null ? "(asked next)" : q.protect ? "five-word code" : "none (bearer link)"]);
    if (q.op === "list") rows.push(["Showing", q.filter]);
    if (q.op === "share" || q.op === "take_back") rows.push(["Gift", q.index === null ? "(picked next)" : `#${q.index}`]);
    printTable("GIFT (nothing signed; the PIN is asked last)", rows);
  }
  if (r.kind === "payment_link") {
    printTable("PAYMENT REQUEST (not signed yet)", [
      ["Amount", `${r.request.amount} ${r.request.asset}`],
      ["Network", `${r.request.network} (chain id ${r.request.chainId})`],
      ["Pays into", `${r.request.accountName} · ${r.request.recipient}`],
    ]);
  }
  if (r.kind === "schedule_form") printTable("SCHEDULE (pre-filled; finish it in the Scheduled payments screen)", Object.entries(r.prefill).map(([k, v]) => [k, v === null ? "-" : typeof v === "string" ? v : JSON.stringify(v)]));
  for (const w of r.warnings) if (r.kind !== "draft") console.log(`     ${YELLOW("warning:")} ${clean(w.message)}`);

  const a = r.audit;
  const llm = a.llm ? `  llm: ${a.llm.calls} call(s)${a.llm.repairs ? `, ${a.llm.repairs} repair(s)` : ""}${a.llm.fallbackUsed ? ", fallback" : ""}${a.llm.tools.length ? `, tools: ${a.llm.tools.join(" ")}` : ""}` : "";
  console.log(DIM(clean(`     ${a.step} · ${a.rule}${llm}`)));
  if (a.skippedChecks.length) console.log(`     ${YELLOW("skipped:")} ${clean(a.skippedChecks.join(" | "))}`);
  if (opts.audit) {
    console.log(DIM(`     intent: ${a.intent ? `${a.intent.status} ${a.intent.intents.join(",")}${a.intent.input_flags.length ? ` flags=${a.intent.input_flags.join(",")}` : ""}` : "-"}`));
    for (const s of a.stages) {
      const v = s.blocked ? RED("BLOCKED") : s.flagged ? YELLOW("flagged") : s.failedOpen ? YELLOW("failed open") : s.ran ? "pass" : "not run";
      console.log(DIM(`     · ${s.stage.padEnd(26)} ${String(s.mode ?? "always").padEnd(8)} ${v}${s.score !== null ? `  score=${s.score.toFixed(3)}` : ""}${s.detail ? `  ${clean(s.detail)}` : ""}`));
    }
    console.log(DIM(`     timings ms: ${Object.entries(a.timingsMs).map(([k, v]) => `${k}=${Math.round(v)}`).join(" ")}`));
  }
}
