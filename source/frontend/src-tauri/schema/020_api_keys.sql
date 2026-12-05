-- The user's own LLM provider keys, entered in Settings (NEAR AI, OpenRouter). Kept here, inside the encrypted
-- profile, so they survive a restart; Rust pushes them to the sidecar after unlock and never returns them to the
-- webview. The shared web-search key is a build-time setting, not stored here.
CREATE TABLE IF NOT EXISTS api_keys (
    kind TEXT PRIMARY KEY NOT NULL CHECK (kind IN ('nearai', 'openrouter')),
    value TEXT NOT NULL CHECK (length(value) BETWEEN 1 AND 512),
    updated_at INTEGER NOT NULL CHECK (updated_at >= 0)
) STRICT;

PRAGMA user_version = 20;
