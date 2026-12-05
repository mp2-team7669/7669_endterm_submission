-- Schema v5: scheduled payments signed by the wallet core (Rust). See README.md.
-- Applied by the native Storage owner in ONE transaction (together with any earlier missing steps).
-- A failure rolls back. Times are Unix ms (UTC).

-- One sealed key per authorization: ONLY that schedule's account's private key, AES-256-GCM under a
-- key derived from this profile's database key and the authorization id, bound to the schedule's
-- terms (account, recipient, maximum amount, fee cap) as associated data. Read only by native Rust
-- (commands/schedules.rs creates it, scheduler.rs signs with it); never returned by a command.
-- Deleting the row revokes it.
CREATE TABLE schedule_signing_keys (
    authorization_id TEXT PRIMARY KEY NOT NULL
        REFERENCES schedule_authorizations(id) ON DELETE CASCADE,
    account_index INTEGER NOT NULL CHECK (account_index BETWEEN 0 AND 2147483647),
    sealed TEXT NOT NULL CHECK (json_valid(sealed) AND length(sealed) <= 1024),
    created_at INTEGER NOT NULL CHECK (created_at >= 0)
) STRICT;

-- Schedules authorized the old way (an OWS token plus a copy of the whole wallet secret) can no
-- longer be signed: Node's OWS signer is gone. Their credentials are deleted here (the database runs
-- with secure_delete for this), their authorizations revoked, and the schedules blocked with a
-- reason; creating the schedule again (one PIN) gives it a sealed key.
PRAGMA secure_delete = ON;
UPDATE scheduled_transactions
    SET status = 'blocked',
        status_reason = 'Scheduled payments are now signed by the wallet core. Create this schedule again to keep paying.'
    WHERE status IN ('active', 'paused');
UPDATE schedule_authorizations SET status = 'revoked' WHERE status = 'active';
DELETE FROM schedule_credentials;

PRAGMA user_version = 5;
