-- Add the Light client privacy switch to existing safety_preferences tables.
-- Rebuild the table because SQLite CHECK constraints cannot be altered in place.
ALTER TABLE safety_preferences RENAME TO safety_preferences_v7;

CREATE TABLE safety_preferences (
    key TEXT PRIMARY KEY NOT NULL CHECK (key IN (
        'always_full_address', 'warn_above_wei', 'warn_new_recipient', 'light_client'
    )),
    value_json TEXT NOT NULL CHECK (json_valid(value_json)),
    source TEXT NOT NULL CHECK (source IN ('chat', 'settings')),
    updated_at INTEGER NOT NULL CHECK (updated_at >= 0)
) STRICT;

INSERT INTO safety_preferences (key, value_json, source, updated_at)
SELECT key, value_json, source, updated_at FROM safety_preferences_v7;

DROP TABLE safety_preferences_v7;

PRAGMA user_version = 8;
