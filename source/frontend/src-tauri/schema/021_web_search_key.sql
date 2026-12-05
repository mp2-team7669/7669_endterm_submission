-- Allow the web search key from Settings in api_keys (kind 'websearch', value '<service>:<key>' with the service
-- tavily, exa or firecrawl), so it survives a restart inside the encrypted profile like the LLM keys.
-- Rebuild the table because SQLite CHECK constraints cannot be altered in place.
ALTER TABLE api_keys RENAME TO api_keys_v20;

CREATE TABLE api_keys (
    kind TEXT PRIMARY KEY NOT NULL CHECK (kind IN ('nearai', 'openrouter', 'websearch')),
    value TEXT NOT NULL CHECK (length(value) BETWEEN 1 AND 600),
    updated_at INTEGER NOT NULL CHECK (updated_at >= 0)
) STRICT;

INSERT INTO api_keys (kind, value, updated_at) SELECT kind, value, updated_at FROM api_keys_v20;

DROP TABLE api_keys_v20;

PRAGMA user_version = 21;
