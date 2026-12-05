// Run one repro.mts against BOTH checkouts in a single command and give one verdict.
//
// A repro script calls runBoth() when it is started without --paws. runBoth() runs the same script twice, once in
// the buggy checkout and once in current main, each from that checkout's own backend/ or frontend/ folder so the
// checkout's packages resolve. It shows both outputs and then checks:
//   0f0de0c -> exit 1 (VULNERABLE: the attack works)   and   current main -> exit 0 (NOT REPRODUCED: blocked/fixed)
//
// Checkouts (override with env): PAWS_OLD (default ~/eth/PAWS-0f0de0c), PAWS_MAIN (default ~/eth/PAWS-23852de7).
// Every other argument (e.g. --yes) is passed to both runs.
// Exit: 0 = vulnerable at old AND fixed at main; 1 = still vulnerable at main; 3 = old not vulnerable;
//       2 = a run could not run.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

type Run = { label: string; dir: string; code: number; commit: string };

export function runBoth(selfUrl: string, sub: "backend" | "frontend"): never {
  const self = fileURLToPath(selfUrl);
  const pass = process.argv.slice(2);
  const targets = [
    { label: "BUGGY COMMIT", dir: resolve(process.env.PAWS_OLD ?? `${homedir()}/eth/PAWS-0f0de0c`) },
    { label: "CURRENT MAIN", dir: resolve(process.env.PAWS_MAIN ?? `${homedir()}/eth/PAWS-23852de7`) },
  ];
  const runs: Run[] = [];
  for (const t of targets) {
    const commit =
      spawnSync("git", ["-C", t.dir, "log", "-1", "--format=%h %ad %s", "--date=short"], { encoding: "utf8" }).stdout?.trim() ||
      "?";
    const line = "=".repeat(100);
    process.stdout.write(`\n${line}\n${t.label}: ${t.dir}\ncommit: ${commit}\n${line}\n`);
    if (!existsSync(`${t.dir}/${sub}/node_modules`)) {
      process.stdout.write(`no ${sub}/node_modules in ${t.dir}: run pnpm install there\n`);
      runs.push({ ...t, code: 2, commit });
      continue;
    }
    const r = spawnSync("pnpm", ["exec", "tsx", self, "--paws", t.dir, ...pass], { cwd: `${t.dir}/${sub}`, stdio: "inherit" });
    const code = r.status ?? 2;
    process.stdout.write(`[${t.label} exit ${code}]\n`);
    runs.push({ ...t, code, commit });
  }
  const [old, main] = runs as [Run, Run];
  const word = (c: number) => (c === 1 ? "VULNERABLE" : c === 0 ? "NOT REPRODUCED" : `COULD NOT RUN (exit ${c})`);
  process.stdout.write(`\n${"#".repeat(100)}\nSUMMARY\n`);
  process.stdout.write(`  ${old.commit.split(" ")[0]} (buggy):  ${word(old.code)}\n`);
  process.stdout.write(`  ${main.commit.split(" ")[0]} (main):   ${word(main.code)}\n`);
  let code: number;
  if (old.code === 1 && main.code === 0) {
    process.stdout.write("VERDICT: PASS: the attack works at the buggy commit and is blocked/fixed on current main\n");
    code = 0;
  } else if (old.code > 1 || main.code > 1) {
    process.stdout.write("VERDICT: INCOMPLETE: one of the runs could not run (see its output above)\n");
    code = 2;
  } else if (main.code === 1) {
    process.stdout.write(`VERDICT: STILL VULNERABLE ON MAIN${old.code === 1 ? " (vulnerable at both commits)" : ""}\n`);
    code = 1;
  } else {
    process.stdout.write("VERDICT: NOT SHOWN: the buggy commit did not reproduce the attack\n");
    code = 3;
  }
  process.exit(code);
}
