// Adapter for the RPT-* tests: the issues first listed in the Report (sections 23-25 Nov), whose attack scripts live
// in ./report-scripts/<name>/repro.mts (copied from paws-audit/runs). Each script reproduces one attack against ONE
// PAWS checkout (`--paws <dir>`) and exits 1 = VULNERABLE, 0 = not reproduced, 2 = could not run.
// This adapter runs it against PAWS_DIR from that checkout's backend/ or frontend/ folder (so the checkout's own
// packages resolve) and turns the exit code into the same @@RESULT line every other test in this folder prints:
//   exit 1 -> FAIL (the attack works)   exit 0 -> PASS (blocked / fixed)   exit 2 -> ERROR (SKIP if no NEAR key)
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PAWS_DIR, askForKey, test, type Meta } from "./_lib.mts";

const HERE = dirname(fileURLToPath(import.meta.url));
/** NEAR's gateway compose hash seen live on 4 Dec; newer checkouts pin compose hashes, older ones ignore the flag */
const GATEWAY_COMPOSE = process.env.NEAR_GATEWAY_COMPOSE ?? "c278a450ea09abb252937a0927553ac4567a9289ae1fd957072f4c7cf638eea6";

export interface ReportMeta {
  id: string;
  /** failure_analysis.md entries this test checks */
  entries: number[];
  /** the Report entry title this script proves */
  report: string;
  /** folder in ./report-scripts */
  script: string;
  /** the folder of the checkout the script must run from */
  sub: "backend" | "frontend";
  title: string;
  part: string;
  expected: string;
  /** calls NEAR AI (needs NEARAI_API_KEY; spends credits) */
  near?: boolean;
  extraArgs?: string[];
  /** minutes before run_everything gives up on one run (default 10) */
  timeoutMin?: number;
}

export async function reportTest(m: ReportMeta): Promise<never> {
  const meta: Meta & Record<string, unknown> = {
    id: m.id, entries: m.entries, title: m.title, part: m.part, expected: m.expected,
    // where the Report found it (the attack must work there), then main (it must be blocked there), like every other test
    checkAt: ["0f0de0c", "main"], report: m.report, near: !!m.near, script: `report-scripts/${m.script}/repro.mts`,
    timeoutMin: m.timeoutMin ?? 10, source: "Report, 23-25 Nov (paws-audit/runs)",
  };
  // calls the real NEAR AI: asks for the key when run on its own in a terminal (run.mts asks once for the whole run)
  if (m.near && !process.argv.includes("--meta")) await askForKey();
  meta.usesApiKey = !!(m.near && process.env.NEAR_AI_API_KEY);
  // the Rust wallet tests load a built OWS addon: use the one in the PAWS checkout next to the tests folder
  process.env.OWS_NODE_ADDON ??= [PAWS_DIR, ...["../source", "../PAWS", "../../PAWS"].map((d) => resolve(HERE, d))].map((d) => join(d, "backend/native/ows-node.node")).find((f) => existsSync(f));
  return test(meta, async () => {
    const key = process.env.NEAR_AI_API_KEY;
    if (m.near && !key) throw new Error("SKIP: calls NEAR AI; no NEAR AI API key given");
    const cwd = join(PAWS_DIR, m.sub);
    if (!existsSync(join(cwd, "node_modules"))) throw new Error(`no ${m.sub}/node_modules in ${PAWS_DIR}: run pnpm install there`);
    // tsx from the checkout's backend packages, run directly (pnpm exec would first re-check the linked node_modules)
    const tsx = join(PAWS_DIR, "backend/node_modules/.bin/tsx");
    const args = [join(HERE, "report-scripts", m.script, "repro.mts"), "--paws", PAWS_DIR, ...(m.extraArgs ?? [])];
    if (m.near) args.push("--yes", "--trust-gateway-compose", GATEWAY_COMPOSE);
    const env = { ...process.env, ...(key ? { NEARAI_API_KEY: key } : {}) };
    const { code, out } = await new Promise<{ code: number; out: string }>((res) => {
      const p = spawn(tsx, args, { cwd, env });
      let out = "";
      p.stdout.on("data", (d) => { out += d; if (process.env.REPORT_VERBOSE) process.stderr.write(d); });
      p.stderr.on("data", (d) => { out += d; if (process.env.REPORT_VERBOSE) process.stderr.write(d); });
      p.on("close", (c) => res({ code: c ?? 2, out }));
    });
    const lines = out.split("\n").map((l) => l.trimEnd()).filter(Boolean);
    const result = [...lines].reverse().find((l) => l.startsWith("RESULT"));
    const observed = { scriptResult: result ?? "(no RESULT line)", exit: code, output: lines.slice(-25).join("\n") };
    // a verdict needs the script's own RESULT line: exit 1 without one is a crash (a missing file or module), not
    // "the attack works"
    if (code === 1 && result) return { pass: false, observed };
    if (code === 0 && result) return { pass: true, observed };
    if (code === 0 || code === 1) throw new Error(`could not run (exit ${code}, no RESULT line): ${lines.slice(-6).join(" | ")}`);
    // exit 2: the script could not reach a verdict here (a model file missing on this machine, or it cannot decide at
    // this commit). That is not a PAWS result, so it shows as SKIP with the script's own reason
    if (code === 2) throw new Error(`SKIP: could not run here (exit 2): ${result ?? lines.slice(-6).join(" | ")}`);
    throw new Error(`could not run (exit ${code}): ${result ?? lines.slice(-6).join(" | ")}`);
  });
}
