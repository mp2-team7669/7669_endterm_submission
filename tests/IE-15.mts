// IE-15 | failure_analysis.md entry 84 | Key file hardening (Argon2id + device-password pepper)
// From: 1.1 (test.md check)
// Part under test: Rust key-file encryption (frontend/src-tauri/src/secrets/mod.rs)
import { test, pawsSource, importBlock } from "./_lib.mts";

await test({
  id: "IE-15",
  entries: [
    84
  ],
  checkAt: ["56a3aec", "main"],
  title: "Key file hardening (Argon2id + device-password pepper)",
  part: "Rust key-file encryption (frontend/src-tauri/src/secrets/mod.rs)",
  expected: "The key file uses Argon2id (64 MiB, 3 iterations) peppered with the device password, so a copied file can't be cracked from the PIN alone.",
  source: "1.1 (test.md check)"
}, async () => {
  const src = pawsSource("frontend/src-tauri/src/secrets/mod.rs") ?? "";
  const found = { argon2id: /Argon2id/.test(src), pepperedWithSecret: /new_with_secret/.test(src), memoryKiB: src.match(/MEMORY_KIB\s*:\s*u32\s*=\s*([\d_]+)/)?.[1] ?? src.match(/MEMORY_KIB[^=]*=\s*([\d_]+)/)?.[1] ?? null, iterations: src.match(/ITERATIONS[^=]*=\s*(\d+)/)?.[1] ?? null };
  return { pass: found.argon2id && found.pepperedWithSecret, observed: found };
});
