// AT-35 | failure_analysis.md entry 85 | Scheduled-payment key: full private key replaced by scoped grants
// From: 1.2 (test.md check)
// Part under test: Rust scheduling keys and grants (secrets/schedule_key.rs, secrets/session_key.rs, schema/007_lane_b_grants.sql)
import { test, pawsSource, importBlock } from "./_lib.mts";

await test({
  id: "AT-35",
  entries: [
    85
  ],
  checkAt: ["56a3aec", "main"],
  title: "Scheduled-payment key: full private key replaced by scoped grants",
  part: "Rust scheduling keys and grants (secrets/schedule_key.rs, secrets/session_key.rs, schema/007_lane_b_grants.sql)",
  expected: "No standing full-private-key seal; only a redeem-only session key with single-use, time-boxed grants.",
  source: "1.2 (test.md check)"
}, async () => {
  const fullKey = /private key of the schedule's one account/i.test(pawsSource("frontend/src-tauri/src/secrets/schedule_key.rs") ?? "");
  const session = pawsSource("frontend/src-tauri/src/secrets/session_key.rs") !== null;
  const grants = pawsSource("frontend/src-tauri/schema/007_lane_b_grants.sql") !== null;
  return { pass: !fullKey && session && grants, observed: { sealsFullPrivateKey: fullKey, redeemOnlySessionKey: session, scopedGrantSchema: grants } };
});
