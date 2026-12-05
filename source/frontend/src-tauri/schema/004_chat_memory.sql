-- Schema v4: chat memory (docs/tasks/app-wiring-and-memory.md §2). See README.md.
-- Applied by the native Storage owner in ONE transaction (together with any earlier missing steps).
-- A failure rolls back. Adds tables only; no existing table is altered. Times are Unix ms (UTC).
-- Never stored here: message text, model text, tool output, amounts, secrets.

-- Which contacts were added from chat (Phase 2). contacts itself is unchanged.
CREATE TABLE contact_origins (
    contact_id TEXT PRIMARY KEY NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
    source TEXT NOT NULL CHECK (source IN ('chat')),
    added_at INTEGER NOT NULL CHECK (added_at >= 0),
    confirmed_at INTEGER CHECK (confirmed_at IS NULL OR confirmed_at >= added_at)
) STRICT;

-- Session memory (Phase 3). recovery_session (from 001) is the current chat; these hang off it.
-- Deleting the recovery_session row (new chat, expiry) deletes everything below.
CREATE TABLE session_mentions (
    session_id TEXT NOT NULL REFERENCES recovery_session(session_id) ON DELETE CASCADE,
    seq INTEGER NOT NULL CHECK (seq >= 0),
    turn INTEGER NOT NULL CHECK (turn >= 0),
    kind TEXT NOT NULL CHECK (kind IN ('person', 'address', 'ens', 'token')),
    value TEXT NOT NULL CHECK (length(value) BETWEEN 1 AND 128),
    -- For an address/ENS linked to a person in the same session ("send her … to 0x…"): that person's seq.
    linked_to INTEGER,
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    PRIMARY KEY (session_id, seq)
) STRICT;

CREATE TABLE session_turns (
    session_id TEXT NOT NULL REFERENCES recovery_session(session_id) ON DELETE CASCADE,
    turn INTEGER NOT NULL CHECK (turn >= 0),
    -- Intents only (JSON array of taxonomy names), never text.
    intents_json TEXT NOT NULL CHECK (json_valid(intents_json)),
    outcome TEXT NOT NULL CHECK (outcome IN ('answer', 'clarify', 'blocked', 'draft', 'schedule_form', 'error')),
    -- seqs of the mentions this turn added or referred to (JSON array of integers)
    mentions_json TEXT NOT NULL CHECK (json_valid(mentions_json)),
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    PRIMARY KEY (session_id, turn)
) STRICT;

-- Stricter-only safety settings from chat or Settings (Phase 4). preferences is unchanged.
CREATE TABLE safety_preferences (
    key TEXT PRIMARY KEY NOT NULL CHECK (key IN (
        'always_full_address', 'warn_above_wei', 'warn_new_recipient', 'light_client'
    )),
    value_json TEXT NOT NULL CHECK (json_valid(value_json)),
    source TEXT NOT NULL CHECK (source IN ('chat', 'settings')),
    updated_at INTEGER NOT NULL CHECK (updated_at >= 0)
) STRICT;

PRAGMA user_version = 4;
