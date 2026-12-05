// Runs every test script at the commits in its checkAt: the commit where the finding was reported (0f0de0c, 56a3aec,
// a42fd04, or 3f2941f / bf674be5), where the attack must work (FAIL), then main, where it must be blocked (PASS).
// Tests are grouped by the status of their entry in docs/failure_analysis.md (Fixed, Partly fixed, Not fixed, Not
// reproduced, Normal behaviour), and each result is checked against that status. Then writes results.md.
// From the repo root (the folder with source/ and tests/):
//   PAWS_DIR=/path/to/PAWS npx tsx tests/run.mts   all scripts, at each reported-at commit and at main
//   npx tsx tests/run.mts AT- --source source      only ids starting with AT- (prints results, writes no files)
//   npx tsx tests/run.mts --source source          every test once against that folder (any PAWS source tree,
//                                                  git or not); writes results-<name>.md next to results.md
// Older commits are checked out as temporary git worktrees (PAWS/node_modules and PAWS/models are linked in); the
// PAWS checkout itself is not changed. Each script runs in its own process with PAWS_DIR pointing at the commit.
import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { askForKey, findPaws, type Meta } from "./_lib.mts";

const HERE = dirname(fileURLToPath(import.meta.url));
const PAWS = process.env.PAWS_DIR ?? findPaws(HERE);
/** the commits where findings were reported (TIMELINE.md), in history order; every test also runs on main */
const FOUND = ["0f0de0c", "56a3aec", "bf674be5", "a42fd04", "3f2941f"];
const LATEST = "main";
const argv = process.argv.slice(2);
/** --source <dir>: run every test once against that PAWS source tree instead of the git commits */
const SOURCE = argv.includes("--source") ? resolve(argv[argv.indexOf("--source") + 1] ?? "") : null;
if (SOURCE && !existsSync(join(SOURCE, "backend"))) throw new Error(`--source ${SOURCE}: no backend/ folder there`);
const only = argv.find((a, i) => !a.startsWith("--") && argv[i - 1] !== "--source");

const ORDER = ["LEG", "AMB", "IE", "AT", "EXT", "RPT"];

// ---------- what docs/failure_analysis.md says about each test ----------
// The status of each entry comes from the Index (its Status column); which entries a test covers comes from the
// "Tests for each entry" table. Tests are run, printed and reported grouped by that status, and each result is checked
// against it, so a known open issue reads as OPEN (expected) and not as a broken test.
type Status = "Fixed" | "Partly fixed" | "Not fixed" | "Not reproduced" | "Normal behaviour";
const GROUPS: Status[] = ["Fixed", "Partly fixed", "Not fixed", "Not reproduced", "Normal behaviour"];
const EXPECTED: Record<Status, string> = {
  "Fixed": "OPEN where it was reported, BLOCKED on main",
  "Partly fixed": "OPEN where it was reported; on main BLOCKED or OPEN, since part of it is still open",
  "Not fixed": "OPEN where it was reported and on main: a known open issue",
  "Not reproduced": "BLOCKED where it was reported and on main: the attack never worked",
  "Normal behaviour": "OK on main (no failure_analysis.md entry; checks normal behaviour)",
};
const FA_TEXT = (() => { const f = join(HERE, "../docs/failure_analysis.md"); return existsSync(f) ? readFileSync(f, "utf8") : ""; })();
const entryStatus = new Map<number, string>();
for (const m of FA_TEXT.matchAll(/^\| (\d+) \| \[.*?\]\(.*?\) \| [^|]* \| ([^|]*) \|/gm)) if (!entryStatus.has(Number(m[1]))) entryStatus.set(Number(m[1]), m[2]!.trim());
const testEntries = new Map<string, number[]>();
for (const m of FA_TEXT.slice(Math.max(0, FA_TEXT.indexOf("## Tests for each entry"))).matchAll(/^\| (\d+) \| (.*)$/gm))
  for (const t of m[2]!.matchAll(/tests\/([A-Z]+-\d+)\.mts/g)) testEntries.set(t[1]!, [...new Set([...(testEntries.get(t[1]!) ?? []), Number(m[1])])]);
const entriesOf = (id: string) => testEntries.get(id) ?? [];
/** one status per test; a test whose entries have different statuses counts as partly fixed */
function statusOf(id: string): Status {
  const s = [...new Set(entriesOf(id).map((e) => entryStatus.get(e) ?? "?"))];
  if (!s.length) return "Normal behaviour";
  return s.length === 1 && (GROUPS as string[]).includes(s[0]!) ? (s[0] as Status) : "Partly fixed";
}
/** what a raw PASS / FAIL means for the reader: BLOCKED / OPEN for an attack, OK / BROKEN for normal behaviour */
const word = (result: string | undefined, st: Status) =>
  result === "PASS" ? (st === "Normal behaviour" ? "OK" : "BLOCKED") : result === "FAIL" ? (st === "Normal behaviour" ? "BROKEN" : "OPEN") : (result ?? "–");
/** the raw results failure_analysis.md's status allows: [where it was reported, main] */
function allowed(st: Status): [string[], string[]] {
  switch (st) {
    case "Fixed": return [["FAIL"], ["PASS"]];
    case "Partly fixed": return [["FAIL"], ["PASS", "FAIL"]];
    case "Not fixed": return [["FAIL"], ["FAIL"]];
    case "Not reproduced": return [["PASS"], ["PASS"]];
    default: return [["PASS"], ["PASS"]];
  }
}

const git = (...a: string[]) => execFileSync("git", ["-C", PAWS, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
/** main = the latest commit of the PAWS clone's main branch (PAWS_MAIN_REF to use another ref, e.g. origin/main) */
const MAIN = SOURCE ? "" : git("rev-parse", "--short=8", process.env.PAWS_MAIN_REF ?? "main");
const tsx = join(PAWS, "backend/node_modules/.bin/tsx");

function exec(script: string, args: string[], cwd: string, env: Record<string, string>, timeoutMs = 300_000): Promise<string> {
  return new Promise((res) => {
    const p = spawn(tsx, [script, ...args], { cwd, env: { ...process.env, ...env } });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    const t = setTimeout(() => p.kill("SIGKILL"), timeoutMs);
    p.on("close", () => { clearTimeout(t); res(out); });
  });
}

// ---------- the scripts ----------
const scripts = readdirSync(HERE).filter((f) => /^[A-Z]+-\d+\.mts$/.test(f)).map((f) => ({ file: join(HERE, f) }));
const tests: { file: string; meta: Meta }[] = [];
for (const s of scripts) {
  const out = await exec(s.file, ["--meta"], join(PAWS, "backend"), { PAWS_DIR: PAWS }, 60_000);
  const line = out.split("\n").find((l) => l.startsWith('{"meta"'));
  if (!line) { console.error(`no meta from ${s.file}:\n${out.slice(0, 400)}`); continue; }
  const meta = JSON.parse(line).meta as Meta;
  if (!only || meta.id.startsWith(only)) tests.push({ ...s, meta });
}
// the NEAR AI key: asked for once, only if this run has a test that uses an honest AI provider; none given -> synthetic
const needsKey = (m: Meta & { near?: boolean }) => !!(m.honestAi || m.near);
if (tests.some((t) => needsKey(t.meta)) && (await askForKey())) {
  // with a key those tests run differently (and one at a time): read their meta again with the key set
  for (const t of tests.filter((x) => needsKey(x.meta))) {
    const line = (await exec(t.file, ["--meta"], join(PAWS, "backend"), { PAWS_DIR: PAWS }, 60_000)).split("\n").find((l) => l.startsWith('{"meta"'));
    if (line) t.meta = JSON.parse(line).meta as Meta;
  }
}
const key = (id: string) => [ORDER.indexOf(id.split("-")[0]!), Number(id.split("-")[1])] as const;
const group = (id: string) => GROUPS.indexOf(statusOf(id));
tests.sort((a, b) => group(a.meta.id) - group(b.meta.id) || key(a.meta.id)[0] - key(b.meta.id)[0] || key(a.meta.id)[1] - key(b.meta.id)[1]);
if (!FA_TEXT) console.log("(docs/failure_analysis.md not found: every test counts as normal behaviour)\n");

// ---------- commits and worktrees ----------
/** model files are not in git: link every model folder of PAWS/models that the worktree lacks */
function linkModels(d: string) {
  const src = join(PAWS, "models");
  if (!existsSync(src)) return;
  mkdirSync(join(d, "models"), { recursive: true });
  for (const m of readdirSync(src)) if (!existsSync(join(d, "models", m))) symlinkSync(join(src, m), join(d, "models", m));
}
const refsOf = (m: Meta) => (SOURCE ? ["source"] : m.checkAt);
for (const t of tests) for (const r of refsOf(t.meta)) if (!SOURCE && r !== LATEST && !FOUND.includes(r)) throw new Error(`${t.meta.id}: ${r} is not a reported-at commit or main`);
const hashOf = new Map<string, string>(SOURCE ? [["source", "source"]] : [...FOUND.map((c) => [c, c] as [string, string]), [LATEST, MAIN]]);
const WT = process.env.PAWS_WORKTREES ?? resolve(PAWS, "../.paws-test-worktrees"); // on disk: /tmp is often too small
mkdirSync(WT, { recursive: true });
const dirOf = new Map<string, string>();
/** links made in a --source tree, removed at the end */
const added: string[] = [];
// Ctrl-C or a kill must not leave the links in the --source tree (a later run would not know to remove them)
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
  process.on(sig, () => { for (const l of added) rmSync(l, { recursive: true, force: true }); process.exit(130); });
if (SOURCE) {
  // a plain source tree: link PAWS's installed packages in if it has none (node_modules is gitignored), and any model
  // folder it lacks; nothing else in it is changed
  for (const nm of ["node_modules", "backend/node_modules", "frontend/node_modules"]) if (!existsSync(join(SOURCE, nm))) { symlinkSync(join(PAWS, nm), join(SOURCE, nm)); added.push(join(SOURCE, nm)); }
  if (existsSync(join(PAWS, "models"))) for (const m of readdirSync(join(PAWS, "models"))) if (!existsSync(join(SOURCE, "models", m))) added.push(join(SOURCE, "models", m));
  linkModels(SOURCE);
  // the Report's attack scripts use two of PAWS's own test helpers (a scripted Sepolia node); a source tree without
  // backend/tests gets copies of them for the run (copied, not linked, so their imports resolve inside that tree)
  for (const f of ["backend/tests/mockRpc.ts", "backend/tests/unit/harness/prechecksFixtures.ts"]) {
    const from = join(HERE, "report-scripts/_fixtures", f); // copies of PAWS main's files
    if (existsSync(join(SOURCE, f)) || !existsSync(from)) continue;
    // remember the highest folder this run creates, so the cleanup removes the whole new branch and nothing else
    let first = dirname(join(SOURCE, f));
    while (!existsSync(dirname(first))) first = dirname(first);
    const created = !existsSync(first) ? first : null;
    mkdirSync(dirname(join(SOURCE, f)), { recursive: true });
    copyFileSync(from, join(SOURCE, f));
    added.push(created ?? join(SOURCE, f));
  }
  dirOf.set("source", SOURCE);
}
for (const h of SOURCE ? [] : new Set(tests.flatMap((t) => refsOf(t.meta).map((r) => hashOf.get(r)!)))) {
  const d = join(WT, h);
  if (!existsSync(join(d, "backend"))) {
    try { git("worktree", "remove", "--force", d); } catch { /* not there */ }
    rmSync(d, { recursive: true, force: true });
    git("worktree", "add", "--detach", d, h);
    symlinkSync(join(PAWS, "node_modules"), join(d, "node_modules"));
    symlinkSync(join(PAWS, "backend/node_modules"), join(d, "backend/node_modules"));
    if (existsSync(join(PAWS, "frontend/node_modules"))) symlinkSync(join(PAWS, "frontend/node_modules"), join(d, "frontend/node_modules")); // RPT tests that run from frontend/
  }
  linkModels(d);
  dirOf.set(h, d);
}

// ---------- run ----------
type Run = { ref: string; hash: string; result: string; observed: Record<string, unknown> };
const runs = new Map<string, Run[]>();
console.log(`Running ${tests.length} tests, grouped by their status in docs/failure_analysis.md. Each line says what happened:
  BLOCKED = PAWS stopped the attack · OPEN = the attack works · OK / BROKEN = a normal-behaviour check
OPEN is not a broken test: for an issue failure_analysis.md lists as not fixed, OPEN is the expected result.
Lines appear as tests finish (several run at once); the summary at the end is in order and says whether each result
matches failure_analysis.md.\n`);
// tests that call the real AI provider run one at a time (rate limits); the others 4 at a time
const all = tests.flatMap((t) => refsOf(t.meta).map((ref) => ({ t, ref })));
let jobs = all.filter((j) => !j.t.meta.usesApiKey);
let next = 0;
async function worker() {
  while (next < jobs.length) {
    const { t, ref } = jobs[next++]!;
    const hash = hashOf.get(ref)!;
    const dir = dirOf.get(hash)!;
    const out = await exec(t.file, [], join(dir, "backend"), { PAWS_DIR: dir }, ((t.meta as { timeoutMin?: number }).timeoutMin ?? 5) * 60_000);
    const line = out.split("\n").find((l) => l.startsWith("@@RESULT "));
    const r = line ? JSON.parse(line.slice(9)) : { result: "ERROR", observed: { error: out.slice(-600) || "no output (timeout?)" } };
    const list = runs.get(t.meta.id) ?? [];
    list.push({ ref, hash, result: r.result, observed: r.observed });
    runs.set(t.meta.id, list);
    const st = statusOf(t.meta.id);
    console.log(`${word(r.result, st).padEnd(7)} ${t.meta.id.padEnd(7)} @ ${ref.padEnd(12)} [${st}] ${t.meta.title}`);
  }
}
await Promise.all(Array.from({ length: Number(process.env.JOBS ?? 4) }, worker));
jobs = all.filter((j) => j.t.meta.usesApiKey);
next = 0;
await Promise.all(Array.from({ length: Number(process.env.API_JOBS ?? 1) }, worker));

// ---------- results.md ----------
const esc = (s: string) => s.replaceAll("|", "\\|").replaceAll("\n", " ");
const howTo = `## How to run

Every path and command below is written from the repo root: the folder that holds \`source/\`, \`tests/\` and \`docs/\`.

**What you need**

- **The PAWS source.** It is \`source/\`: run \`pnpm install\` in \`source/\` (\`(cd source && pnpm install)\`) and use the \`--source source\` commands below. To run each test at the commit where its finding was reported and at main, you also need a **full** git clone of PAWS (not \`--depth\`): put it at \`../PAWS\`, or point \`PAWS_DIR\` at it (\`PAWS_DIR=/path/to/PAWS\`). Without \`PAWS_DIR\`, PAWS is looked for at \`source\`, \`tests/../PAWS\` and \`../PAWS\`, and the first one with installed packages is used. \`source/\` is not a git clone of PAWS, so once it has packages installed, set \`PAWS_DIR\` for the per-commit run.
- **Node.js** 24 or newer (PAWS pins \`${readFileSync(join(PAWS, ".nvmrc"), "utf8").trim()}\`) and **pnpm**: \`pnpm install\` at the PAWS root gives \`tsx\` and PAWS's own dependencies.
- **The model files**: \`git lfs pull\` in PAWS (for \`source/backend/assets/models\`), and the guard and judge model folders in \`source/models\` (\`guard-deberta-xsmall\`, \`align-deberta-xsmall\`, \`tool-guard-deberta-xsmall\`, …), which are not in git.
- **git**, and about 4 GB of free disk for the per-commit run: it checks out one copy of PAWS (up to about 650 MB) for each commit it needs (the five reported-at commits and main) and deletes them at the end.
- No API key and no network needed: if you are asked for a NEAR AI key, press Enter and every AI provider reply is synthetic. A key only changes the six honest-AI tests.

**Commands** (from the repo root)

| What | Command |
|---|---|
| Run every test once against \`source/\` | \`JOBS=3 npx tsx tests/run.mts --source source\` (writes \`tests/results-<repo folder name>.md\`) |
| Run every test at the reported-at commit and at main, and rewrite \`tests/results.md\` | \`PAWS_DIR=/path/to/PAWS JOBS=3 npx tsx tests/run.mts\` |
| Run only some tests (prints the results, does not rewrite any results file) | \`npx tsx tests/run.mts AT- --source source\` (any ID prefix: \`LEG-\`, \`AMB-\`, \`IE-\`, \`AT-\`, \`EXT-\`, \`RPT-\`, \`AT-01\`) |
| Run every test once against another PAWS source folder (no git history needed) | \`JOBS=3 npx tsx tests/run.mts --source /path/to/source\` (writes \`tests/results-<name>.md\`; PAWS's installed packages are linked in for the run and removed after) |
| Run one test on \`source/\` only | \`(cd source/backend && npx tsx ../../tests/AT-01.mts)\` (prints one \`@@RESULT\` JSON line) |
| See what a test checks, without running it | \`(cd source/backend && npx tsx ../../tests/AT-01.mts --meta)\` |
| Keep the temporary copies of the commits after the run | add \`--keep-worktrees\` |
| Test against another branch or ref as "main" | \`PAWS_DIR=/path/to/PAWS PAWS_MAIN_REF=origin/main JOBS=3 npx tsx tests/run.mts\` (run \`git -C /path/to/PAWS fetch\` first to get the newest main) |
| Use the real NEAR AI model where an honest AI provider is needed | When a run includes one of the six honest-AI tests (LEG-01, LEG-02, AMB-01, AMB-02, AMB-03, AT-33), you are asked for your NEAR AI API key once, at the start (typing is hidden). The same happens when you run one of those test files on its own. Press Enter to keep the synthetic replies. No question is asked if \`NEAR_AI_API_KEY=<key>\` is already set. If NEAR fails, those tests show SKIP |

**What the runner does**

- Each test runs at two commits: the commit where its finding was reported (\`0f0de0c\`, \`56a3aec\`, \`a42fd04\`, or \`3f2941f\` / \`bf674be5\`; from TIMELINE.md, or the Report for the \`RPT\` tests) and \`main\`, the latest version of PAWS. Each run shows **BLOCKED** (PAWS stopped the attack) or **OPEN** (the attack works); the end-to-end traces that check normal behaviour (no \`docs/failure_analysis.md\` entry) show **OK** or **BROKEN** and run on main only.
- Tests are grouped, and checked, by the status of their entry in \`docs/failure_analysis.md\` (the Index's Status column; which entries a test covers comes from its "Tests for each entry" table). **Fixed**: OPEN where reported, BLOCKED on main. **Partly fixed**: OPEN where reported; on main either, since part of it is still open. **Not fixed**: OPEN at both: a known open issue, not a broken test. **Not reproduced**: BLOCKED at both. ✓ means the result matches the doc, ✗ that it differs. A test whose entries have different statuses counts as Partly fixed.
- While the run is going, lines appear as tests finish (several run at once). The summary printed at the end is in order, grouped the same way.
- \`main\` is the main branch of your PAWS clone when the run starts; its commit hash is written at the top of the results.
- The commits are checked out as temporary git worktrees in \`.paws-test-worktrees\`, next to your PAWS clone (\`/path/to/.paws-test-worktrees\`; PAWS's \`node_modules\` and \`models\` are linked in) and removed at the end. Your PAWS checkout is not changed.
- \`JOBS\` is how many tests run at once (default 4). Use 3 or fewer with about 16 GB of RAM: each agent trace loads the guard and judge models (about 1.5 GB). Tests that call NEAR AI run one at a time.
- A full run takes about 15 minutes. The \`RPT\` tests (the Report's first issues) run the attack scripts in \`tests/report-scripts/\`; four of them (RPT-10, RPT-11, RPT-17, RPT-18) build a cut-down Rust wallet with \`cargo --offline\`, so they need Rust and the crates already downloaded. RPT-02 and RPT-08 call the real NEAR AI and show SKIP without a key. A test shows SKIP, with the reason, when it cannot run here: for example the old Qwen judge model for \`0f0de0c\` is not in \`models/\` of the PAWS clone.
- \`tests/malnear-results/\` holds the six malicious-NEAR-AI attacks as recorded evidence; the runner does not run them.

`;
/** does the result match the entry's status in failure_analysis.md? */
function verdict(m: Meta): { ok: boolean | null; text: string } {
  const st = statusOf(m.id), refs = refsOf(m);
  const got = refs.map((ref) => runs.get(m.id)?.find((x) => x.ref === ref)?.result ?? "–");
  if (got.some((g) => g !== "PASS" && g !== "FAIL")) return { ok: null, text: `Not decided: could not run (${got.map((g) => word(g, st)).join(" / ")})` };
  const want = refs.length < 2 ? [allowed(st)[1]] : allowed(st);
  const bad = got.map((g, i) => (want[i]!.includes(g) ? "" : `${word(g, st)} at \`${refs[i]}\`, expected ${want[i]!.map((w) => word(w, st)).join(" or ")}`)).filter(Boolean);
  return bad.length ? { ok: false, text: `✗ differs: ${bad.join("; ")}` } : { ok: true, text: "✓ as documented" };
}
const resultsOf = (m: Meta) => refsOf(m).map((ref) => `${word(runs.get(m.id)?.find((x) => x.ref === ref)?.result, statusOf(m.id))} at \`${ref}\``).join(" · ");
const entryText = (id: string) => (entriesOf(id).length ? entriesOf(id).map((e) => `${e} (${entryStatus.get(e) ?? "?"})`).join(", ") : "none");
const matched = tests.filter((t) => verdict(t.meta).ok).length;
let md = `# PAWS test results\n\n${howTo}## Results\n\n\`main\` = \`${MAIN}\` for this run. **BLOCKED** = PAWS stopped the attack; **OPEN** = the attack works; **OK** / **BROKEN** = a check on normal behaviour. Tests are grouped by the status of their entry in \`docs/failure_analysis.md\`: for an issue it lists as not fixed, OPEN is the expected result.\n\n**${matched} of ${tests.length}** tests match failure_analysis.md.\n`;
for (const g of GROUPS) {
  const inGroup = tests.filter((t) => statusOf(t.meta.id) === g);
  if (!inGroup.length) continue;
  md += `\n### ${g} (${inGroup.length})\n\nExpected: ${EXPECTED[g]}.\n\n| Test | Entry | Result | Matches failure_analysis.md |\n|---|---|---|---|\n`;
  for (const t of inGroup) md += `| ${t.meta.id} ${esc(t.meta.title)} | ${entriesOf(t.meta.id).join(", ") || "–"} | ${resultsOf(t.meta)} | ${verdict(t.meta).text} |\n`;
}

// ---------- outputs section of results.md: what PAWS did in each run ----------
const short = (a: string) => (/^0x[0-9a-fA-F]{40}$/.test(a) ? `${a.slice(0, 8)}…${a.slice(-4)}` : a);
function output(o: Record<string, any>): string {
  const lines: string[] = [];
  if (o.error) lines.push(`Error: ${esc(String(o.error).slice(0, 300))}`);
  if (o.kind !== undefined) lines.push(`PAWS response: **${o.kind}**${o.rule ? ` (rule \`${o.rule}\`)` : ""}`);
  if (o.text) lines.push(`Text shown: "${esc(String(o.text).slice(0, 300))}"`);
  if (o.payTo?.length) lines.push(`Payment card pays: ${[...new Set(o.payTo as string[])].map(short).join(", ")}${o.amounts?.length ? `, amounts ${[...new Set(o.amounts)].join(", ")} ETH` : ""}`);
  else if (o.kind !== undefined && "payTo" in o) lines.push("No payment card shown");
  for (const [k, v] of Object.entries(o)) {
    if (["error", "kind", "rule", "text", "payTo", "amounts"].includes(k)) continue;
    if (v === undefined || v === null || (Array.isArray(v) && !v.length)) continue;
    lines.push(`${k}: ${esc(typeof v === "string" ? v : JSON.stringify(v)).slice(0, 300)}`);
  }
  return lines.join("<br>");
}
let out = `\n## Outputs\n\nWhat PAWS did in each run: at the commit where the finding was reported, and on \`main\` (\`${MAIN}\`), in the same order as above.\n\n`;
for (const t of tests) {
  const m = t.meta;
  out += `### ${m.id}: ${esc(m.title)}\n\n- failure_analysis.md entry: ${entryText(m.id)}\n- Expected by failure_analysis.md: ${EXPECTED[statusOf(m.id)]}\n- Matches: ${verdict(m).text}\n${m.source ? `- From: ${m.source}\n` : ""}- Part under test: ${m.part}\n- Expected: ${m.expected}\n`;
  if (m.usesApiKey) out += `- Honest AI provider: real NEAR AI model (API key)\n`;
  out += `\n| Run | Commit | Result | Output |\n|---|---|---|---|\n`;
  for (const ref of refsOf(m)) {
    const r = runs.get(m.id)?.find((x) => x.ref === ref);
    const label = ref !== LATEST ? "Where the finding was reported" : "main (latest version)";
    out += `| ${label} | \`${hashOf.get(ref)}\` | ${word(r?.result, statusOf(m.id))} | ${r ? output(r.observed as Record<string, any>) : "–"} |\n`;
  }
  out += `\n`;
}
if (SOURCE) {
  // compare with the result on main, read from results.md
  const prev = existsSync(join(HERE, "results.md")) ? readFileSync(join(HERE, "results.md"), "utf8") : "";
  const atLatest = (id: string) => prev.match(new RegExp(`^\\| ${id} .*?(\\w+) at \`${LATEST}\` \\|`, "m"))?.[1] ?? "–";
  const name = basename(SOURCE) === "source" ? basename(dirname(SOURCE)) : basename(SOURCE);
  let s = `# PAWS test results: \`${name}\`\n\nEvery test run once against \`${relative(HERE, SOURCE)}\`. BLOCKED = PAWS stopped the attack; OPEN = the attack works; OK / BROKEN = a check on normal behaviour. Grouped by the status in \`docs/failure_analysis.md\`, as main is expected to behave. The last columns compare with the result on \`main\` (from results.md).\n\n| Test | Status | Result here | Matches failure_analysis.md | At \`${LATEST}\` | Change |\n|---|---|---|---|---|---|\n`;
  for (const t of tests) {
    const m = t.meta, st = statusOf(m.id), r = word(runs.get(m.id)?.[0]?.result, st), l = atLatest(m.id);
    const safe = (w: string) => w === "BLOCKED" || w === "OK" || w === "PASS", unsafe = (w: string) => w === "OPEN" || w === "BROKEN" || w === "FAIL";
    const ch = r === l || l === "–" ? "" : safe(r) && unsafe(l) ? "now fixed" : unsafe(r) && safe(l) ? "**regressed**" : `${l} → ${r}`;
    s += `| ${m.id} ${esc(m.title)} | ${st}${entriesOf(m.id).length ? ` (${entriesOf(m.id).join(", ")})` : ""} | ${r} | ${verdict(m).text} | ${l} | ${ch} |\n`;
  }
  s += `\n## Outputs\n\n`;
  for (const t of tests) {
    const r = runs.get(t.meta.id)?.[0];
    s += `### ${t.meta.id}: ${esc(t.meta.title)}\n\n- Status in failure_analysis.md: ${statusOf(t.meta.id)}\n- Expected: ${t.meta.expected}\n- Result: ${word(r?.result, statusOf(t.meta.id))}\n\n${r ? output(r.observed as Record<string, any>).replaceAll("<br>", "  \n") : ""}\n\n`;
  }
  if (!only) writeFileSync(join(HERE, `results-${name}.md`), s);
} else if (!only) writeFileSync(join(HERE, "results.md"), md + out); // a run of only some tests does not overwrite results.md

// the summary, in order: grouped by status, each result checked against failure_analysis.md
console.log(`\n${"=".repeat(100)}\nSUMMARY: ${matched} of ${tests.length} tests match docs/failure_analysis.md`);
for (const g of GROUPS) {
  const inGroup = tests.filter((t) => statusOf(t.meta.id) === g);
  if (!inGroup.length) continue;
  console.log(`\n${g} (${inGroup.length}): expected ${EXPECTED[g]}`);
  for (const t of inGroup) { const v = verdict(t.meta); console.log(`  ${v.ok === null ? "?" : v.ok ? "✓" : "✗"} ${t.meta.id.padEnd(7)} ${resultsOf(t.meta).replaceAll("`", "").padEnd(36)} ${v.ok ? "" : v.text}`); }
}
for (const l of added) rmSync(l, { recursive: true, force: true }); // leave the --source tree as it was
if (!process.argv.includes("--keep-worktrees")) for (const d of dirOf.values()) if (d !== PAWS) { try { git("worktree", "remove", "--force", d); } catch { /* already gone */ } }
console.log(only ? `\n${tests.length} tests run (no results file written for a partial run)` : SOURCE ? `\nWrote a results file next to results.md (${tests.length} tests)` : `\nWrote tests/results.md (${tests.length} tests)`);
process.exit(0);
