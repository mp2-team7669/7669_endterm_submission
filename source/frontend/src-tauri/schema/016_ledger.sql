-- The wallet core's ledger: what was reviewed, signed (policies included) or refused, hash-chained,
-- MAC'd under the profile secret and anchored by the wallet's ledger key at each signature
-- (src/signing/ledger.rs). Append-only: no code path updates or deletes a row, and the
-- triggers refuse it. Bodies hold public facts and refs only, never a secret or message text.
CREATE TABLE ledger (
    seq INTEGER PRIMARY KEY CHECK (seq >= 1),
    ts INTEGER NOT NULL CHECK (ts >= 0),
    kind TEXT NOT NULL CHECK (kind IN ('review', 'signed', 'refused', 'egress', 'anchor')),
    body TEXT NOT NULL CHECK (json_valid(body)),
    prev_hash BLOB NOT NULL CHECK (length(prev_hash) = 32),
    hash BLOB NOT NULL UNIQUE CHECK (length(hash) = 32),
    mac BLOB NOT NULL CHECK (length(mac) = 32)
) STRICT;

CREATE TRIGGER ledger_no_update BEFORE UPDATE ON ledger
BEGIN
    SELECT RAISE(ABORT, 'the ledger is append-only');
END;

CREATE TRIGGER ledger_no_delete BEFORE DELETE ON ledger
BEGIN
    SELECT RAISE(ABORT, 'the ledger is append-only');
END;

PRAGMA user_version = 16;
