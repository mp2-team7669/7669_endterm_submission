import { loadEnvLocal } from "./paws/context";
import { checkQuery, EXA_URL, exaApiKey, MAX_RESULTS, SEARCH_TIMEOUT_MS } from "../src/web/search";

async function main() {
  const query = process.argv.slice(2).join(" ").trim();
  if (!query) {
    console.error('Usage: pnpm --filter @paws/core exa "<query>"');
    process.exit(1);
  }
  const q = checkQuery(query);
  const apiKey = exaApiKey(process.env, loadEnvLocal);
  if (!apiKey) {
    console.error("EXA_API_KEY is not set in the environment or .env.local.");
    process.exit(1);
  }

  const res = await fetch(EXA_URL, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": apiKey },
    body: JSON.stringify({ query: q, type: "auto", numResults: MAX_RESULTS, contents: { highlights: true } }),
    signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS),
  });
  const text = await res.text();
  if (!res.ok) {
    console.error(`Exa API error (HTTP ${res.status}): ${text}`);
    process.exit(1);
  }
  try {
    console.log(JSON.stringify(JSON.parse(text), null, 2));
  } catch {
    console.log(text);
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
});
