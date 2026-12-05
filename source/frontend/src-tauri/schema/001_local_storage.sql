-- Applied once by the native Storage owner after opening a keyed SQLCipher
-- connection, with foreign_keys enabled, inside a transaction. See README.md.
-- Times are Unix milliseconds in UTC. Addresses/hashes are raw 20/32-byte blobs.
-- Wallet secrets and account derivation metadata remain in the OWS vault.

CREATE TABLE contacts (
    id TEXT PRIMARY KEY NOT NULL CHECK (length(id) > 0),
    name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 128),
    address BLOB NOT NULL CHECK (length(address) = 20),
    chain_id TEXT NOT NULL CHECK (
        chain_id GLOB 'eip155:[1-9]*'
        AND substr(chain_id, 8) NOT GLOB '*[^0-9]*'
    ),
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    updated_at INTEGER NOT NULL CHECK (updated_at >= created_at)
) STRICT;

CREATE TABLE preferences (
    key TEXT PRIMARY KEY NOT NULL CHECK (key IN (
        'display_currency', 'language', 'default_network',
        'default_account', 'auto_lock_minutes'
    )),
    value_json TEXT NOT NULL CHECK (json_valid(value_json)),
    updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
    CHECK (CASE key
        WHEN 'auto_lock_minutes' THEN
            json_type(value_json) = 'integer' AND json_extract(value_json, '$') > 0
        ELSE
            json_type(value_json) = 'text'
            AND length(trim(json_extract(value_json, '$'))) BETWEEN 1 AND 256
    END)
) STRICT;

-- A singleton holds the current chat only; this is not a conversation archive.
CREATE TABLE recovery_session (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    session_id TEXT NOT NULL UNIQUE CHECK (length(session_id) > 0),
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
    expires_at INTEGER NOT NULL CHECK (expires_at > created_at)
) STRICT;

CREATE TABLE recovery_messages (
    session_id TEXT NOT NULL REFERENCES recovery_session(session_id) ON DELETE CASCADE,
    sequence INTEGER NOT NULL CHECK (sequence >= 0),
    role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'tool', 'app_notice')),
    origin TEXT NOT NULL CHECK (origin IN (
        'user_typed', 'model_generated', 'tool_result', 'external_content', 'app'
    )),
    content TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('complete', 'interrupted')),
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    PRIMARY KEY (session_id, sequence)
) STRICT;

-- Monitoring state, not signing permission. Multiple hashes may use one nonce
-- because a replacement transaction intentionally reuses the original nonce.
CREATE TABLE tracked_transactions (
    chain_id TEXT NOT NULL CHECK (
        chain_id GLOB 'eip155:[1-9]*'
        AND substr(chain_id, 8) NOT GLOB '*[^0-9]*'
    ),
    tx_hash BLOB NOT NULL CHECK (length(tx_hash) = 32),
    account_address BLOB NOT NULL CHECK (length(account_address) = 20),
    nonce TEXT NOT NULL CHECK (
        length(nonce) BETWEEN 1 AND 78
        AND nonce NOT GLOB '*[^0-9]*'
        AND (nonce = '0' OR substr(nonce, 1, 1) <> '0')
    ),
    status TEXT NOT NULL CHECK (status IN (
        'unknown', 'pending', 'included', 'finalized', 'dropped', 'replaced'
    )),
    block_number INTEGER CHECK (block_number >= 0),
    block_hash BLOB CHECK (length(block_hash) = 32),
    receipt_status INTEGER CHECK (receipt_status IN (0, 1)),
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
    PRIMARY KEY (chain_id, tx_hash),
    CHECK (
        (status IN ('included', 'finalized')
            AND block_number IS NOT NULL AND block_hash IS NOT NULL
            AND receipt_status IS NOT NULL)
        OR
        (status NOT IN ('included', 'finalized')
            AND block_number IS NULL AND block_hash IS NULL
            AND receipt_status IS NULL)
    )
) STRICT;

CREATE INDEX tracked_transactions_by_account
    ON tracked_transactions(chain_id, account_address, status);

-- stream_id identifies a particular filter and its version, not an RPC request.
-- Advance only after that stream's results have been saved in the same transaction.
CREATE TABLE polling_progress (
    chain_id TEXT NOT NULL CHECK (
        chain_id GLOB 'eip155:[1-9]*'
        AND substr(chain_id, 8) NOT GLOB '*[^0-9]*'
    ),
    account_address BLOB NOT NULL CHECK (length(account_address) = 20),
    stream_id TEXT NOT NULL CHECK (length(trim(stream_id)) BETWEEN 1 AND 128),
    block_number INTEGER NOT NULL CHECK (block_number >= 0),
    block_hash BLOB NOT NULL CHECK (length(block_hash) = 32),
    updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
    PRIMARY KEY (chain_id, account_address, stream_id)
) STRICT;

PRAGMA user_version = 1;
