// @pipeline near-ai
/**
 * `pnpm harness attest pins [--json]`: for review before a pin update (docs/decisions/attestation-pins.md). Fetches
 * a fresh attestation report per configured model over Tor (no API key, no prompt) and shows, per quote, each
 * pinned field and whether attestation.pins accepts it, and for a model quote the GPU check (gpu.ts) against
 * attestation.pins.gpu.
 *
 * The values are read from the quotes without DCAP: a review aid, not the check (`pnpm harness status` runs that).
 * Never copy live values into the pins without reviewing what changed and why.
 */
import { randomBytes } from "node:crypto";
import { Quote } from "@phala/dcap-qvl";
import { z } from "zod";
import { appCompose, decodeJson, reportUrl } from "../../src/llm/attest";
import { NEAR_BASE_URL } from "../../src/llm/near";
import { checkGpus, GpuFailure, observeGpus } from "../../src/llm/gpu";
import { acceptedPins, FIELDS, observePins, type Field, type Role } from "../../src/llm/pins";
import type { AttestationPins } from "../../src/llm/pinSchema";
import { createTorFetcher } from "../../src/llm/tor";
import { pipelineOptions } from "../../src/security/switches";
import { loadConfig } from "../paws/context";
import { EXIT, UsageError, type Args } from "./args";
import { printTable } from "./render";

const Entry = z.looseObject({ intel_quote: z.string(), event_log: z.unknown(), info: z.unknown(), nvidia_payload: z.unknown().optional() });
const Report = z.looseObject({ gateway_attestation: Entry.optional(), model_attestations: z.array(Entry).default([]) });
const Info = z.looseObject({ vm_config: z.unknown() });

interface Row {
  title: string;
  vmConfig: string | null;
  fields: { field: Field | "GPUs"; value: string; pinned: boolean }[];
  error: string | null;
}

/** A model quote's GPUs against attestation.pins.gpu: the full GPU check (gpu.ts), shown with the first GPU's versions. */
function gpuRow(payload: unknown, nonceHex: string, pins: AttestationPins): Row["fields"][number] {
  const p = decodeJson(payload);
  const first = observeGpus(p)[0]?.report;
  const versions = first ? `driver ${first.driverVersion}, vBIOS ${first.vbiosVersion}` : "";
  try {
    return { field: "GPUs", value: `${checkGpus(p, nonceHex, pins.gpu, Math.floor(Date.now() / 1000))} verified, ${versions}`, pinned: true };
  } catch (e) {
    if (e instanceof GpuFailure) return { field: "GPUs", value: `${e.message} (${versions})`, pinned: false };
    throw e;
  }
}

function inspect(title: string, role: Role, entry: z.infer<typeof Entry>, pins: AttestationPins, nonceHex: string): Row {
  const info = Info.safeParse(decodeJson(entry.info));
  const vmConfig = info.success && info.data.vm_config !== undefined ? JSON.stringify(decodeJson(info.data.vm_config)).slice(0, 120) : null;
  try {
    const report = Quote.parse(Buffer.from(entry.intel_quote, "hex")).report;
    const td = report.asTd10() ?? report.asTd15()?.base;
    if (!td) return { title, vmConfig, fields: [], error: "not a TDX quote" };
    const compose = appCompose(entry.info);
    if (compose === null) return { title, vmConfig, fields: [], error: "no app_compose" };
    const seen = observePins(role, { mrTd: td.mrTd, rtmr0: td.rtMr0, rtmr1: td.rtMr1, rtmr2: td.rtMr2 }, decodeJson(entry.event_log), compose, pins[role]);
    const accepted = acceptedPins(role, pins);
    const fields: Row["fields"] = FIELDS.map((field) => ({ field, value: seen[field], pinned: accepted[field].includes(seen[field]) }));
    if (role === "model") fields.push(gpuRow(entry.nvidia_payload, nonceHex, pins));
    return { title, vmConfig, fields, error: null };
  } catch (e) {
    return { title, vmConfig, fields: [], error: e instanceof Error ? e.message : String(e) };
  }
}

export async function attest(args: Args): Promise<number> {
  if (args.pos[0] !== "pins") throw new UsageError("usage: pnpm harness attest pins [--json]");
  const cfg = loadConfig({}).config;
  const pins = cfg.attestation?.pins;
  if (!pins) throw new Error("no attestation.pins in paws.security.json: nothing passes the check (docs/decisions/attestation-pins.md)");
  const { main, fallback } = pipelineOptions(cfg).models;
  const tor = createTorFetcher();
  const rows: Row[] = [];
  try {
    await tor.ready();
    for (const model of new Set([main, fallback])) {
      const nonceHex = randomBytes(32).toString("hex");
      const res = await tor.fetch(reportUrl(NEAR_BASE_URL, model, nonceHex), { headers: { accept: "application/json" }, signal: AbortSignal.timeout(90_000) });
      if (!res.ok) throw new Error(`the attestation report for ${model} failed (HTTP ${res.status})`);
      const report = Report.safeParse(await res.json());
      if (!report.success) throw new Error(`the attestation report for ${model} has an unexpected shape`);
      if (report.data.gateway_attestation) rows.push(inspect(`${model} · gateway`, "gateway", report.data.gateway_attestation, pins, nonceHex));
      report.data.model_attestations.forEach((m, i) => rows.push(inspect(`${model} · model ${i}`, "model", m, pins, nonceHex)));
    }
  } finally {
    tor.close();
  }

  const allPinned = rows.every((r) => r.error === null && r.fields.every((f) => f.pinned));
  if (args.b.has("--json")) {
    console.log(JSON.stringify({ allPinned, rows }, null, 2));
    return allPinned ? EXIT.ok : EXIT.error;
  }
  for (const r of rows) {
    if (r.error !== null) {
      printTable(r.title, [["ERROR", r.error]]);
      continue;
    }
    printTable(
      r.title,
      r.fields.map(({ field, value, pinned }) => [
        field,
        `${pinned ? "pinned    " : "NOT PINNED"}  ${value.length > 32 ? `${value.slice(0, 32)}…` : value}${!pinned && field === "RTMR0" && r.vmConfig ? `  (vm_config, unverified: ${r.vmConfig})` : ""}`,
      ]),
    );
  }
  console.log(`\n${allPinned ? "Every quote matches the pins." : "Some values are not pinned: review what changed before updating paws.security.json (docs/decisions/attestation-pins.md)."}`);
  return allPinned ? EXIT.ok : EXIT.error;
}
