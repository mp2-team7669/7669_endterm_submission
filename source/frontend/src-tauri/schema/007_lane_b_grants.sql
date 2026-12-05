-- Schema v7: scheduled payments become on-chain grants from the wallet's agent account (Lane B,
-- research/scopes/21-lane-b-plan.md). See README.md.
-- Applied by the native Storage owner in ONE transaction (together with any earlier missing steps).
-- A failure rolls back. Times are Unix ms (UTC).

-- One random session key per wallet: the only key the scheduler holds. It can only redeem the
-- wallet's grants (the DelegationManager and each grant's caveats enforce that on chain). Sealed by
-- the wallet core under this profile's secret (secrets/session_key.rs); never backed up, never
-- returned by a command.
CREATE TABLE wallet_session_keys (
    wallet TEXT PRIMARY KEY NOT NULL CHECK (length(wallet) BETWEEN 1 AND 64),
    address BLOB NOT NULL UNIQUE CHECK (length(address) = 20),
    sealed TEXT NOT NULL CHECK (json_valid(sealed) AND length(sealed) <= 1024),
    created_at INTEGER NOT NULL CHECK (created_at >= 0)
) STRICT;

-- The signed grants (ERC-7710 delegations from the agent to the session key) of a schedule: one per
-- payment for daily, weekly, monthly and one-time schedules (one use inside [valid_after,
-- valid_before)), or one for a fixed "every N minutes" interval (period cap until valid_before).
-- `delegation` is the signed delegation as JSON; its terms become public once it is redeemed.
CREATE TABLE schedule_grants (
    delegation_hash BLOB PRIMARY KEY NOT NULL CHECK (length(delegation_hash) = 32),
    authorization_id TEXT NOT NULL REFERENCES schedule_authorizations(id) ON DELETE CASCADE,
    occurrence_index INTEGER CHECK (occurrence_index IS NULL OR occurrence_index >= 0),
    delegation TEXT NOT NULL CHECK (json_valid(delegation) AND length(delegation) <= 8192),
    valid_after INTEGER NOT NULL CHECK (valid_after >= 0),
    valid_before INTEGER NOT NULL CHECK (valid_before > valid_after),
    status TEXT NOT NULL CHECK (status IN ('active', 'used', 'disabling', 'disabled', 'frozen')),
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    UNIQUE (authorization_id, occurrence_index)
) STRICT;
CREATE INDEX schedule_grants_by_authorization ON schedule_grants (authorization_id, valid_after);

-- The agent's kill-switch delegation to a holder (main, or later a panic key), per wallet: redeeming
-- it bumps the agent's nonce at the DelegationManager, which freezes every grant.
CREATE TABLE kill_switches (
    wallet TEXT NOT NULL CHECK (length(wallet) BETWEEN 1 AND 64),
    holder BLOB NOT NULL CHECK (length(holder) = 20),
    delegation TEXT NOT NULL CHECK (json_valid(delegation) AND length(delegation) <= 4096),
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    PRIMARY KEY (wallet, holder)
) STRICT;

-- The agent's on-chain revocations: one transaction disabling a schedule's grants (`grants`: their
-- delegation hashes, lowercase hex), or freezing every grant by bumping the agent's nonce. The
-- scheduler follows each by hash until it is confirmed or fails; never re-signed.
CREATE TABLE grant_revocations (
    tx_hash BLOB PRIMARY KEY NOT NULL CHECK (length(tx_hash) = 32),
    wallet TEXT NOT NULL CHECK (length(wallet) BETWEEN 1 AND 64),
    kind TEXT NOT NULL CHECK (kind IN ('disable', 'freeze')),
    account BLOB NOT NULL CHECK (length(account) = 20),
    nonce INTEGER NOT NULL CHECK (nonce >= 0),
    grants TEXT NOT NULL CHECK (json_valid(grants) AND length(grants) <= 8192),
    status TEXT NOT NULL CHECK (status IN ('pending', 'confirmed', 'failed')),
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    updated_at INTEGER NOT NULL CHECK (updated_at >= created_at)
) STRICT;
CREATE INDEX grant_revocations_pending ON grant_revocations (status) WHERE status = 'pending';

-- The account that pays (the agent). account_address stays the account that SENDS the payment
-- transaction (the session key), which lanes, nonces and reconciliation key on.
ALTER TABLE schedule_authorizations ADD COLUMN payer_address BLOB
    CHECK (payer_address IS NULL OR length(payer_address) = 20);

-- Schedules signed with a sealed copy of an account key stop: the keys are deleted (the database
-- runs with secure_delete for this), their authorizations revoked, and the schedules blocked with a
-- reason; creating the schedule again (one PIN) gives it on-chain grants.
PRAGMA secure_delete = ON;
UPDATE scheduled_transactions
    SET status = 'blocked',
        status_reason = 'Scheduled payments now use an on-chain grant from your agent account. Create this schedule again to keep paying.'
    WHERE status IN ('active', 'paused');
UPDATE schedule_authorizations SET status = 'revoked' WHERE status = 'active';
DELETE FROM schedule_signing_keys;

PRAGMA user_version = 7;
