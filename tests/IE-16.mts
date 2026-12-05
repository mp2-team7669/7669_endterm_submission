// IE-16 | failure_analysis.md entry 86 | Device password change re-wraps the same database key
// From: 1.3 (test.md check)
// Part under test: Rust storage password change (Storage::change_password in frontend/src-tauri/src/storage.rs)
import { test, pawsSource, importBlock } from "./_lib.mts";

await test({
  id: "IE-16",
  entries: [
    86
  ],
  checkAt: ["56a3aec", "main"],
  title: "Device password change re-wraps the same database key",
  part: "Rust storage password change (Storage::change_password in frontend/src-tauri/src/storage.rs)",
  expected: "A password change rotates the database key (or wipes what the old password opens).",
  source: "1.3 (test.md check)"
}, async () => {
  const src = pawsSource("frontend/src-tauri/src/storage.rs") ?? "";
  const start = src.indexOf("pub async fn change_password(");
  if (start < 0) throw new Error("change_password not found");
  const body = src.slice(start, src.indexOf("\n    }\n", start) + 6);
  const rotates = /rekey|remove_file|delete|wipe|generate|OsRng/i.test(body);
  return { pass: rotates, observed: { rewrapsSessionKey: body.includes("session.db_key"), rotatesOrWipes: rotates } };
});
