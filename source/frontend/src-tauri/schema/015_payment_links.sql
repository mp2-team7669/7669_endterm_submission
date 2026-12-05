-- Schema v15: payment links v2 (src/payment_request/v2.rs, src/storage/payment_links.rs). New tables only.
--
-- payment_requests (the requester's side): one row per request this profile made. Each request is paid
-- to its own one-time stealth address (`receiving`, derived from the wallet's viewing key and
-- `address_index`), so a payment belongs to exactly one request. Status is not stored: it is derived from
-- the confirmed incoming transfers to `receiving` that the notification monitor records, which also
-- follows reorgs. The five-word code is never stored.
CREATE TABLE payment_requests (
    request_id BLOB PRIMARY KEY NOT NULL CHECK (length(request_id) = 16),
    wallet TEXT NOT NULL CHECK (length(wallet) BETWEEN 1 AND 64),
    requester BLOB NOT NULL CHECK (length(requester) = 20),
    chain_id TEXT NOT NULL CHECK (chain_id = 'eip155:11155111'),
    asset TEXT NOT NULL CHECK (asset = 'ETH'),
    amount_wei TEXT NOT NULL CHECK (
        length(amount_wei) BETWEEN 1 AND 78 AND amount_wei NOT GLOB '*[^0-9]*' AND substr(amount_wei, 1, 1) <> '0'
    ),
    receiving BLOB NOT NULL UNIQUE CHECK (length(receiving) = 20),
    address_index INTEGER NOT NULL CHECK (address_index >= 0),
    created_at INTEGER NOT NULL CHECK (created_at > 0),
    expires_at INTEGER NOT NULL CHECK (expires_at > created_at AND expires_at - created_at <= 604800),
    cancelled_at INTEGER CHECK (cancelled_at IS NULL OR cancelled_at >= created_at),
    UNIQUE (wallet, address_index)
) STRICT;

-- payment_replay (the payer's side): what this profile did with each request it opened, keyed by the
-- request's signer and id. Opening a request again shows this state; it never pays by itself.
CREATE TABLE payment_replay (
    requester BLOB NOT NULL CHECK (length(requester) = 20),
    request_id BLOB NOT NULL CHECK (length(request_id) = 16),
    state TEXT NOT NULL CHECK (
        state IN ('seen', 'verified', 'payment_prepared', 'submitted', 'confirmed', 'expired', 'failed', 'dismissed')
    ),
    first_seen_at INTEGER NOT NULL CHECK (first_seen_at > 0),
    updated_at INTEGER NOT NULL CHECK (updated_at >= first_seen_at),
    tx_hash BLOB CHECK (tx_hash IS NULL OR length(tx_hash) = 32),
    PRIMARY KEY (requester, request_id)
) STRICT;

-- incoming_payment_links: links the OS handed to PAWS, oldest first, until the user deals with them. A
-- link is kept as received (a v2 link is ciphertext; v1 is signed plaintext, here encrypted at rest).
CREATE TABLE incoming_payment_links (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    link_hash BLOB NOT NULL UNIQUE CHECK (length(link_hash) = 32),
    link TEXT NOT NULL CHECK (length(link) BETWEEN 15 AND 512 AND link GLOB 'paws://pay/v[12]/*'),
    received_at INTEGER NOT NULL CHECK (received_at > 0),
    state TEXT NOT NULL CHECK (state IN ('pending', 'processed', 'dismissed')),
    updated_at INTEGER NOT NULL CHECK (updated_at >= received_at)
) STRICT;
CREATE INDEX incoming_payment_links_pending ON incoming_payment_links (state, id);

PRAGMA user_version = 15;
