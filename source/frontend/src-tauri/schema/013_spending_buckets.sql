-- Schema v13: spending buckets (feature branch feat/bucket-list). A bucket is the user's own label for
-- an outgoing transaction this app tracked. It is app metadata only: it never changes, signs or
-- authorises a transaction, and nothing here is read by the signing path. Bucket names are personal
-- data: they never leave the device and are never sent to a model.

-- Eight fixed defaults plus the user's own buckets. A custom bucket is archived, never deleted, so the
-- transactions filed under it keep their label. `name_key` is the name as Rust compares it (trimmed,
-- lowercased): at most one active bucket per name_key.
CREATE TABLE spending_buckets (
    id TEXT PRIMARY KEY NOT NULL CHECK (
        length(id) BETWEEN 1 AND 64 AND id NOT GLOB '*[^a-z0-9_]*'
    ),
    name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 40 AND name = trim(name)),
    name_key TEXT NOT NULL CHECK (length(name_key) BETWEEN 1 AND 40),
    icon TEXT NOT NULL CHECK (length(icon) BETWEEN 1 AND 32 AND icon NOT GLOB '*[^a-z0-9_]*'),
    is_default INTEGER NOT NULL CHECK (is_default IN (0, 1)),
    sort_order INTEGER NOT NULL CHECK (sort_order >= 0),
    archived_at INTEGER CHECK (archived_at IS NULL OR archived_at >= created_at),
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
    CHECK (is_default = 0 OR archived_at IS NULL)
) STRICT;

CREATE UNIQUE INDEX spending_buckets_active_name
    ON spending_buckets(name_key) WHERE archived_at IS NULL;

-- The defaults can't be renamed, archived, deleted or turned into custom buckets, whatever the caller.
CREATE TRIGGER spending_buckets_defaults_fixed
    BEFORE UPDATE OF name, name_key, icon, is_default, archived_at ON spending_buckets
    WHEN OLD.is_default = 1 OR NEW.is_default <> OLD.is_default
BEGIN
    SELECT RAISE(ABORT, 'default buckets cannot be changed');
END;

CREATE TRIGGER spending_buckets_defaults_kept
    BEFORE DELETE ON spending_buckets
    WHEN OLD.is_default = 1
BEGIN
    SELECT RAISE(ABORT, 'default buckets cannot be deleted');
END;

INSERT OR IGNORE INTO spending_buckets
    (id, name, name_key, icon, is_default, sort_order, archived_at, created_at, updated_at)
VALUES
    ('food', 'Food', 'food', 'food', 1, 1, NULL, 0, 0),
    ('clothes', 'Clothes', 'clothes', 'clothes', 1, 2, NULL, 0, 0),
    ('education', 'Education', 'education', 'education', 1, 3, NULL, 0, 0),
    ('travel', 'Travel', 'travel', 'travel', 1, 4, NULL, 0, 0),
    ('shopping', 'Shopping', 'shopping', 'shopping', 1, 5, NULL, 0, 0),
    ('entertainment', 'Entertainment', 'entertainment', 'entertainment', 1, 6, NULL, 0, 0),
    ('bills_utilities', 'Bills & Utilities', 'bills & utilities', 'bills_utilities', 1, 7, NULL, 0, 0),
    ('others', 'Others', 'others', 'others', 1, 8, NULL, 0, 0);

-- At most one bucket per tracked transaction (same identity as tracked_transactions). No row means
-- uncategorised. Amounts and statuses are never copied here: totals are computed when read.
CREATE TABLE transaction_buckets (
    chain_id TEXT NOT NULL,
    tx_hash BLOB NOT NULL CHECK (length(tx_hash) = 32),
    bucket_id TEXT NOT NULL REFERENCES spending_buckets(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
    assigned_at INTEGER NOT NULL CHECK (assigned_at >= 0),
    PRIMARY KEY (chain_id, tx_hash),
    FOREIGN KEY (chain_id, tx_hash) REFERENCES tracked_transactions(chain_id, tx_hash) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;

CREATE INDEX transaction_buckets_by_bucket ON transaction_buckets(bucket_id);

PRAGMA user_version = 13;
