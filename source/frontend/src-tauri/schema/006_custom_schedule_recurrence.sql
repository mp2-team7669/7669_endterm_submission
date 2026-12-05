-- Schema v6: allow custom interval recurrences (`every:<N>m`) in scheduled_transactions.
-- Existing v2–v5 profiles have the original CHECK (recurrence IN ('once', 'daily', 'weekly', 'monthly')).
-- Rebuilds scheduled_transactions without altering scheduled_occurrences's foreign-key target.

CREATE TABLE scheduled_transactions_new (
    id TEXT PRIMARY KEY NOT NULL CHECK (length(id) BETWEEN 1 AND 64),
    authorization_id TEXT NOT NULL UNIQUE REFERENCES schedule_authorizations(id),
    label TEXT CHECK (label IS NULL OR length(trim(label)) BETWEEN 1 AND 64),
    amount_wei TEXT NOT NULL CHECK (
        length(amount_wei) BETWEEN 1 AND 39 AND amount_wei NOT GLOB '*[^0-9]*'
        AND substr(amount_wei, 1, 1) <> '0'
    ),
    recurrence TEXT NOT NULL CHECK (recurrence IN ('once', 'daily', 'weekly', 'monthly') OR recurrence GLOB 'every:[0-9]*m'),
    start_local TEXT NOT NULL CHECK (
        length(start_local) = 16
        AND start_local GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]'
    ),
    timezone TEXT NOT NULL CHECK (length(timezone) BETWEEN 1 AND 64),
    anchor_day INTEGER NOT NULL CHECK (anchor_day BETWEEN 1 AND 31),
    grace_ms INTEGER NOT NULL CHECK (grace_ms > 0),
    next_index INTEGER NOT NULL DEFAULT 0 CHECK (next_index >= 0),
    next_run_at INTEGER CHECK (next_run_at IS NULL OR next_run_at >= 0),
    status TEXT NOT NULL CHECK (status IN ('active', 'paused', 'blocked', 'completed', 'cancelled')),
    status_reason TEXT CHECK (status_reason IS NULL OR length(status_reason) <= 300),
    last_result TEXT CHECK (last_result IS NULL OR length(last_result) <= 300),
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
    CHECK (status <> 'blocked' OR status_reason IS NOT NULL),
    CHECK (status NOT IN ('active', 'paused') OR next_run_at IS NOT NULL)
) STRICT;

INSERT INTO scheduled_transactions_new (
    id, authorization_id, label, amount_wei, recurrence, start_local, timezone,
    anchor_day, grace_ms, next_index, next_run_at, status, status_reason,
    last_result, created_at, updated_at
)
SELECT
    id, authorization_id, label, amount_wei, recurrence, start_local, timezone,
    anchor_day, grace_ms, next_index, next_run_at, status, status_reason,
    last_result, created_at, updated_at
FROM scheduled_transactions;

DROP TABLE scheduled_transactions;
ALTER TABLE scheduled_transactions_new RENAME TO scheduled_transactions;

PRAGMA user_version = 6;
