-- Schema v18: gift lifecycle (goal 261202-gift-reliability, G-01 to G-06). Never a key, a code or a link.
--
-- `gifts` becomes the allocation ledger: a row is written when a gift index is reserved (before its key is derived)
-- and never deleted, whatever happens to the gift. Its status only moves forward, from the attempts below and the
-- chain. `gifts` is a STRICT table, so its CHECK can't be altered: it is rebuilt, rows kept as they were.
CREATE TABLE gifts_v18 (
    wallet TEXT NOT NULL CHECK (length(wallet) BETWEEN 1 AND 64),
    gift_index INTEGER NOT NULL CHECK (gift_index >= 0 AND gift_index < 2147483648),
    address BLOB NOT NULL UNIQUE CHECK (length(address) = 20),
    -- What the funding sent; NULL when unknown (reserved, or rebuilt by recovery from a swept account).
    amount_wei TEXT CHECK (
        amount_wei IS NULL OR (length(amount_wei) BETWEEN 1 AND 78 AND amount_wei NOT GLOB '*[^0-9]*')
    ),
    -- NULL when unknown (rebuilt by recovery): a re-share then makes a protected link, the safer default.
    protected INTEGER CHECK (protected IS NULL OR protected IN (0, 1)),
    fund_tx_hash BLOB CHECK (fund_tx_hash IS NULL OR length(fund_tx_hash) = 32),
    status TEXT NOT NULL CHECK (status IN (
        'reserved', 'funding_pending', 'funded', 'funding_failed', 'broadcast_unknown',
        'claimed', 'taken_back', 'unknown'
    )),
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    expires_at INTEGER CHECK (expires_at IS NULL OR expires_at >= created_at),
    -- 1 when restore recovery rebuilt the row from the chain: a sweep it can't attribute stays 'unknown'.
    recovered INTEGER NOT NULL DEFAULT 0 CHECK (recovered IN (0, 1)),
    PRIMARY KEY (wallet, gift_index)
) STRICT;

-- A pre-v18 `funded` row was written before its funding was broadcast, so it may be a ghost (the broadcast was
-- rejected): it becomes `broadcast_unknown` until reconciliation finds the funding (then `funded`, or later `claimed`
-- / `taken_back`) or a balance on the gift account. Statuses only move forward, so it can't be the other way round.
INSERT INTO gifts_v18 (wallet, gift_index, address, amount_wei, protected, fund_tx_hash, status, created_at, expires_at, recovered)
    SELECT wallet, gift_index, address, amount_wei, protected, fund_tx_hash,
        CASE WHEN status = 'funded' AND fund_tx_hash IS NOT NULL THEN 'broadcast_unknown' ELSE status END,
        created_at, expires_at, 0
    FROM gifts;
DROP TABLE gifts;
ALTER TABLE gifts_v18 RENAME TO gifts;

-- Every funding, claim and take-back of a gift this profile signed. Written in Rust before the signed bytes leave it,
-- and moved only by Rust looking the transaction up on chain (internal.tx.reconcile): never by a client's report.
-- A transaction the chain doesn't know is 'unknown', never 'failed'.
CREATE TABLE gift_attempts (
    id INTEGER PRIMARY KEY,
    wallet TEXT NOT NULL CHECK (length(wallet) BETWEEN 1 AND 64),
    gift_address BLOB NOT NULL CHECK (length(gift_address) = 20),
    kind TEXT NOT NULL CHECK (kind IN ('fund', 'claim', 'take_back')),
    tx_hash BLOB NOT NULL UNIQUE CHECK (length(tx_hash) = 32),
    -- NULL only for fundings recorded before v18 (looked up by hash when reconciled).
    from_address BLOB CHECK (from_address IS NULL OR length(from_address) = 20),
    nonce TEXT CHECK (nonce IS NULL OR (length(nonce) BETWEEN 1 AND 78 AND nonce NOT GLOB '*[^0-9]*')),
    to_address BLOB CHECK (to_address IS NULL OR length(to_address) = 20),
    amount_wei TEXT CHECK (
        amount_wei IS NULL OR (length(amount_wei) BETWEEN 1 AND 78 AND amount_wei NOT GLOB '*[^0-9]*')
    ),
    -- Whether the gift had a code (a claim's, for `claimed_gifts` once it confirms); NULL when not known.
    protected INTEGER CHECK (protected IS NULL OR protected IN (0, 1)),
    state TEXT NOT NULL CHECK (state IN ('pending', 'confirmed', 'failed', 'unknown')),
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    updated_at INTEGER NOT NULL CHECK (updated_at >= created_at)
) STRICT;
CREATE INDEX gift_attempts_by_gift ON gift_attempts (wallet, gift_address);

-- Fundings recorded before v18 (the rows just made `broadcast_unknown`): their hash only, resolved when reconciled.
-- A hash never found stays 'broadcast_unknown' (a ghost row from a rejected funding).
INSERT INTO gift_attempts (wallet, gift_address, kind, tx_hash, amount_wei, state, created_at, updated_at)
    SELECT wallet, address, 'fund', fund_tx_hash, amount_wei, 'unknown', created_at, created_at
    FROM gifts WHERE fund_tx_hash IS NOT NULL AND status = 'broadcast_unknown';

-- Restore recovery, per wallet and seed (the wallet's first account): a row means the chain was scanned and new gifts
-- start at `high_water` or later. No row means pending: creating a gift is refused until recovery runs, so every
-- wallet (existing, created or restored) is scanned once.
CREATE TABLE gift_recovery (
    wallet TEXT NOT NULL CHECK (length(wallet) BETWEEN 1 AND 64),
    main_address BLOB NOT NULL CHECK (length(main_address) = 20),
    high_water INTEGER NOT NULL CHECK (high_water >= 0 AND high_water < 2147483648),
    scanned_at INTEGER NOT NULL CHECK (scanned_at >= 0),
    PRIMARY KEY (wallet, main_address)
) STRICT;

PRAGMA user_version = 18;
