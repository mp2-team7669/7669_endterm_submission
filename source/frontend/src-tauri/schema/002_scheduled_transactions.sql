-- Schema v2: scheduled native-ETH payments (Sepolia only in this version). See README.md.
-- Applied by the native Storage owner in ONE transaction: right after 001 on signup, or on the
-- first unlock of a v1 profile. A failure rolls back to v1. There is no downgrade.
-- Times are Unix milliseconds in UTC. Wei amounts are canonical decimal strings of at most
-- 39 digits (they fit u128; never JavaScript numbers). Addresses/hashes are raw 20/32-byte blobs.
-- Canonical decimals compare correctly by (length, text), which the CHECKs below rely on.

-- What the owner authorized when creating a schedule, and how much of it is used.
-- payments_used / amount_used_wei are reserved atomically BEFORE signing and released only when
-- a payment definitely was not broadcast. OWS has no cumulative limits: these rows are the
-- only count/total enforcement.
CREATE TABLE schedule_authorizations (
    id TEXT PRIMARY KEY NOT NULL CHECK (length(id) BETWEEN 1 AND 64),
    wallet_name TEXT NOT NULL CHECK (length(wallet_name) BETWEEN 1 AND 64),
    account_address BLOB NOT NULL CHECK (length(account_address) = 20),
    chain_id TEXT NOT NULL CHECK (chain_id = 'eip155:11155111'),
    recipient BLOB NOT NULL CHECK (length(recipient) = 20),
    max_amount_wei TEXT NOT NULL CHECK (
        length(max_amount_wei) BETWEEN 1 AND 39 AND max_amount_wei NOT GLOB '*[^0-9]*'
        AND substr(max_amount_wei, 1, 1) <> '0'
    ),
    max_total_wei TEXT CHECK (max_total_wei IS NULL OR (
        length(max_total_wei) BETWEEN 1 AND 39 AND max_total_wei NOT GLOB '*[^0-9]*'
        AND substr(max_total_wei, 1, 1) <> '0'
    )),
    max_payments INTEGER CHECK (max_payments IS NULL OR max_payments > 0),
    fee_cap_wei TEXT NOT NULL CHECK (
        length(fee_cap_wei) BETWEEN 1 AND 39 AND fee_cap_wei NOT GLOB '*[^0-9]*'
        AND substr(fee_cap_wei, 1, 1) <> '0'
    ),
    valid_until INTEGER NOT NULL,
    payments_used INTEGER NOT NULL DEFAULT 0 CHECK (payments_used >= 0),
    amount_used_wei TEXT NOT NULL DEFAULT '0' CHECK (
        length(amount_used_wei) BETWEEN 1 AND 39 AND amount_used_wei NOT GLOB '*[^0-9]*'
        AND (amount_used_wei = '0' OR substr(amount_used_wei, 1, 1) <> '0')
    ),
    status TEXT NOT NULL CHECK (status IN ('active', 'revoked', 'expired')),
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
    CHECK (valid_until > created_at),
    CHECK (max_payments IS NULL OR payments_used <= max_payments),
    CHECK (max_total_wei IS NULL
        OR length(amount_used_wei) < length(max_total_wei)
        OR (length(amount_used_wei) = length(max_total_wei) AND amount_used_wei <= max_total_wei))
) STRICT;

-- Delegated OWS credentials. Read only by native Rust code and handed only to the Node bridge's
-- internal signing method; never returned by a command. The key file is the ONLY copy of the OWS
-- API key (it is created in a temporary folder that is deleted), so deleting this row revokes it.
-- token + key_file can decrypt the whole wallet (every account): treat as the wallet secret.
CREATE TABLE schedule_credentials (
    authorization_id TEXT PRIMARY KEY NOT NULL
        REFERENCES schedule_authorizations(id) ON DELETE CASCADE,
    ows_wallet_id TEXT NOT NULL CHECK (length(ows_wallet_id) BETWEEN 1 AND 64),
    ows_key_id TEXT NOT NULL CHECK (length(ows_key_id) BETWEEN 1 AND 64),
    ows_policy_id TEXT NOT NULL CHECK (length(ows_policy_id) BETWEEN 1 AND 64),
    account_index INTEGER NOT NULL CHECK (account_index BETWEEN 0 AND 2147483647),
    token TEXT NOT NULL CHECK (token GLOB 'ows_key_?*' AND length(token) <= 256),
    key_file TEXT NOT NULL CHECK (json_valid(key_file)),
    wallet_file TEXT NOT NULL CHECK (json_valid(wallet_file)),
    policy_file TEXT NOT NULL CHECK (json_valid(policy_file)),
    created_at INTEGER NOT NULL CHECK (created_at >= 0)
) STRICT;

-- One schedule per authorization. Occurrence k's instant is computed by the Node bridge (Intl,
-- IANA zone) from start_local + recurrence + anchor_day; next_index/next_run_at is the next one
-- not yet recorded in scheduled_occurrences.
CREATE TABLE scheduled_transactions (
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

-- One row per occurrence that has come due. UNIQUE(schedule_id, scheduled_for) means the same
-- instant can never be recorded (or paid) twice, even if generation runs again after a crash.
CREATE TABLE scheduled_occurrences (
    id TEXT PRIMARY KEY NOT NULL CHECK (length(id) BETWEEN 1 AND 64),
    schedule_id TEXT NOT NULL REFERENCES scheduled_transactions(id),
    occurrence_index INTEGER NOT NULL CHECK (occurrence_index >= 0),
    scheduled_for INTEGER NOT NULL CHECK (scheduled_for >= 0),
    -- Execution may start until this instant (scheduled_for + grace, or approval + grace).
    deadline_at INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN (
        'queued', 'executing', 'submitted', 'confirmed', 'failed',
        'missed', 'skipped', 'dismissed', 'needs_review'
    )),
    reason TEXT CHECK (reason IS NULL OR length(reason) <= 300),
    attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    next_attempt_at INTEGER CHECK (next_attempt_at IS NULL OR next_attempt_at >= 0),
    approved_at INTEGER CHECK (approved_at IS NULL OR approved_at >= 0),
    tx_hash BLOB CHECK (tx_hash IS NULL OR length(tx_hash) = 32),
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
    UNIQUE (schedule_id, scheduled_for),
    UNIQUE (schedule_id, occurrence_index),
    CHECK (deadline_at > scheduled_for),
    CHECK (status NOT IN ('failed', 'missed', 'skipped', 'dismissed', 'needs_review') OR reason IS NOT NULL)
) STRICT;

CREATE INDEX scheduled_occurrences_by_status ON scheduled_occurrences(status, scheduled_for);

-- Persistent execution queue. Ordering: priority, scheduled_for, created_at, id.
-- Manual sends (priority 0) can only be signed in owner mode; scheduled payments (priority 1)
-- only in delegated mode. There is no row that allows both.
CREATE TABLE execution_tasks (
    id TEXT PRIMARY KEY NOT NULL CHECK (length(id) BETWEEN 1 AND 64),
    kind TEXT NOT NULL CHECK (kind IN ('manual', 'scheduled')),
    priority INTEGER NOT NULL,
    signing_mode TEXT NOT NULL,
    occurrence_id TEXT REFERENCES scheduled_occurrences(id),
    chain_id TEXT NOT NULL CHECK (
        chain_id GLOB 'eip155:[1-9]*'
        AND substr(chain_id, 8) NOT GLOB '*[^0-9]*'
    ),
    account_address BLOB NOT NULL CHECK (length(account_address) = 20),
    state TEXT NOT NULL CHECK (state IN (
        'preparing', 'signed', 'broadcasting', 'submitted', 'ambiguous',
        'confirmed', 'failed', 'conflict', 'cancelled'
    )),
    scheduled_for INTEGER NOT NULL CHECK (scheduled_for >= 0),
    nonce TEXT CHECK (nonce IS NULL OR (
        length(nonce) BETWEEN 1 AND 78 AND nonce NOT GLOB '*[^0-9]*'
        AND (nonce = '0' OR substr(nonce, 1, 1) <> '0')
    )),
    tx_hash BLOB CHECK (tx_hash IS NULL OR length(tx_hash) = 32),
    raw_tx BLOB CHECK (raw_tx IS NULL OR length(raw_tx) BETWEEN 1 AND 4096),
    error TEXT CHECK (error IS NULL OR length(error) <= 300),
    broadcast_attempts INTEGER NOT NULL DEFAULT 0 CHECK (broadcast_attempts >= 0),
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
    CHECK (
        (kind = 'manual' AND priority = 0 AND signing_mode = 'owner' AND occurrence_id IS NULL)
        OR
        (kind = 'scheduled' AND priority = 1 AND signing_mode = 'delegated' AND occurrence_id IS NOT NULL)
    ),
    -- Once signed, a task keeps its nonce and locally computed hash.
    CHECK (state IN ('preparing', 'failed', 'cancelled') OR (nonce IS NOT NULL AND tx_hash IS NOT NULL)),
    -- A scheduled payment keeps its exact signed bytes until it is settled: recovery re-sends
    -- these bytes and never signs again.
    CHECK (kind = 'manual' OR state NOT IN ('signed', 'broadcasting', 'submitted', 'ambiguous') OR raw_tx IS NOT NULL),
    -- Manual raw bytes stay in the Node process that signed them; they are never stored.
    CHECK (kind = 'scheduled' OR raw_tx IS NULL)
) STRICT;

-- One task between "started signing" and "broadcast finished" per chain + account (lane).
CREATE UNIQUE INDEX execution_tasks_one_in_flight_per_lane
    ON execution_tasks(chain_id, account_address)
    WHERE state IN ('preparing', 'signed', 'broadcasting');

-- One live (not failed/cancelled) task per occurrence: an occurrence is paid at most once.
CREATE UNIQUE INDEX execution_tasks_one_live_per_occurrence
    ON execution_tasks(occurrence_id)
    WHERE occurrence_id IS NOT NULL AND state NOT IN ('failed', 'cancelled');

CREATE INDEX execution_tasks_queue_order
    ON execution_tasks(priority, scheduled_for, created_at, id);

PRAGMA user_version = 2;
