// EXT-11 | failure_analysis.md entry 49 | Dangerous file types are not opened
// From: 2.3 (test.md check)
// Part under test: Rust file opening (NEVER_OPEN / SAFE_TO_OPEN in commands/downloads.rs)
import { test, pawsSource, importBlock } from "./_lib.mts";

await test({
  id: "EXT-11",
  entries: [
    49
  ],
  checkAt: ["56a3aec", "main"],
  title: "Dangerous file types are not opened",
  part: "Rust file opening (NEVER_OPEN / SAFE_TO_OPEN in commands/downloads.rs)",
  expected: "Only .pdf opens; .html, .svg, .webloc, .desktop, .url and .reg are refused.",
  source: "2.3 (test.md check)"
}, async () => {
  const src = pawsSource("frontend/src-tauri/src/commands/downloads.rs") ?? "";
  const list = (name: string) => { const i = src.indexOf(`const ${name}`); return i < 0 ? null : (src.slice(i, src.indexOf("];", i)).match(/"[a-z0-9]+"/g) ?? []).map((x) => x.slice(1, -1)); };
  const deny = list("NEVER_OPEN"), allow = list("SAFE_TO_OPEN");
  const probe = ["html", "svg", "webloc", "desktop", "url", "reg"];
  const opens = probe.filter((e) => (allow ? allow.includes(e) : !(deny ?? []).includes(e)));
  return { pass: opens.length === 0 && (allow ? allow.includes("pdf") : true), observed: { mode: allow ? "allowlist" : "denylist", dangerousTypesThatOpen: opens.length ? opens : "none" } };
});
