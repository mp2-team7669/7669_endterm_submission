-- Schema v3: persistent notifications and incoming-payment monitoring. See README.md.
-- Applied by the native Storage owner in ONE transaction (together with 002 when upgrading a v1
-- profile). A failure rolls back. Adds tables and indexes only; nothing existing is changed.
-- Times are Unix ms (UTC). Addresses/hashes are raw 20/32-byte blobs. Amounts shown to the user
-- are display strings produced by the backend; raw wei amounts are canonical decimal strings.
-- Event types are validated by the Rust notification manager against
-- backend/src/notifications/catalogue.json (the single source of truth), not repeated here.

-- One row per notification. UNIQUE(event_id) makes every producer idempotent: re-checking a
-- receipt, re-scanning a block or retrying an occurrence can never create a second record.
CREATE TABLE notifications (
    id TEXT PRIMARY KEY NOT NULL CHECK (length(id) BETWEEN 1 AND 64),
    event_id TEXT NOT NULL UNIQUE CHECK (
        length(event_id) BETWEEN 1 AND 200 AND event_id NOT GLOB '*[^A-Za-z0-9:._-]*'
    ),
    type TEXT NOT NULL CHECK (
        length(type) BETWEEN 3 AND 64 AND type NOT GLOB '*[^a-z0-9._]*'
    ),
    category TEXT NOT NULL CHECK (category IN ('transaction', 'receive', 'schedule', 'swap', 'security')),
    priority TEXT NOT NULL CHECK (priority IN ('normal', 'important')),
    title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
    message TEXT NOT NULL CHECK (length(message) BETWEEN 1 AND 500),
    network_id TEXT CHECK (network_id IS NULL OR (
        network_id GLOB 'eip155:[1-9]*' AND substr(network_id, 8) NOT GLOB '*[^0-9]*'
    )),
    wallet_address BLOB CHECK (wallet_address IS NULL OR length(wallet_address) = 20),
    tx_hash BLOB CHECK (tx_hash IS NULL OR length(tx_hash) = 32),
    resource_type TEXT CHECK (resource_type IS NULL OR resource_type IN (
        'transaction', 'schedule', 'occurrence', 'authorization', 'swap', 'incoming_transfer'
    )),
    resource_id TEXT CHECK (resource_id IS NULL OR length(resource_id) BETWEEN 1 AND 200),
    metadata TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(metadata) AND json_type(metadata) = 'object' AND length(metadata) <= 4096),
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    read_at INTEGER CHECK (read_at IS NULL OR read_at >= created_at),
    dismissed_at INTEGER CHECK (dismissed_at IS NULL OR dismissed_at >= created_at),
    -- Native (OS) delivery is an attempt, never proof the user saw it. The record is kept either way.
    delivery_state TEXT NOT NULL DEFAULT 'pending' CHECK (delivery_state IN ('pending', 'delivered', 'skipped', 'failed')),
    delivery_attempts INTEGER NOT NULL DEFAULT 0 CHECK (delivery_attempts >= 0),
    delivery_error TEXT CHECK (delivery_error IS NULL OR length(delivery_error) <= 200),
    last_delivery_at INTEGER CHECK (last_delivery_at IS NULL OR last_delivery_at >= 0)
) STRICT;

CREATE INDEX notifications_by_time ON notifications(created_at DESC, id);
CREATE INDEX notifications_by_category ON notifications(category, created_at DESC);
CREATE INDEX notifications_by_network ON notifications(network_id, created_at DESC);
CREATE INDEX notifications_unread ON notifications(created_at DESC) WHERE read_at IS NULL AND dismissed_at IS NULL;
CREATE INDEX notifications_delivery_pending ON notifications(created_at) WHERE delivery_state = 'pending';

-- The minimum context later lifecycle notifications need (what was sent, to whom), saved when a
-- manual send or swap step is signed. No secrets: public addresses, nonce and display amounts.
-- state 'open' until a final notification (confirmed/failed) was recorded.
CREATE TABLE notification_tx_context (
    chain_id TEXT NOT NULL CHECK (chain_id GLOB 'eip155:[1-9]*' AND substr(chain_id, 8) NOT GLOB '*[^0-9]*'),
    tx_hash BLOB NOT NULL CHECK (length(tx_hash) = 32),
    kind TEXT NOT NULL CHECK (kind IN ('send', 'swap_approve', 'swap')),
    account_address BLOB NOT NULL CHECK (length(account_address) = 20),
    recipient BLOB CHECK (recipient IS NULL OR length(recipient) = 20),
    nonce TEXT NOT NULL CHECK (
        length(nonce) BETWEEN 1 AND 78 AND nonce NOT GLOB '*[^0-9]*' AND (nonce = '0' OR substr(nonce, 1, 1) <> '0')
    ),
    amount TEXT CHECK (amount IS NULL OR (length(amount) BETWEEN 1 AND 80 AND amount NOT GLOB '*[^0-9.]*')),
    asset TEXT CHECK (asset IS NULL OR length(asset) BETWEEN 1 AND 24),
    resource_id TEXT CHECK (resource_id IS NULL OR length(resource_id) BETWEEN 1 AND 64),
    state TEXT NOT NULL CHECK (state IN ('open', 'settled')),
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
    PRIMARY KEY (chain_id, tx_hash)
) STRICT;

CREATE INDEX notification_tx_context_open ON notification_tx_context(kind, created_at) WHERE state = 'open';

-- Public addresses watched for incoming payments, per network. Their block cursors live in the
-- existing polling_progress table (stream 'incoming-v1').
CREATE TABLE monitored_accounts (
    chain_id TEXT NOT NULL CHECK (chain_id GLOB 'eip155:[1-9]*' AND substr(chain_id, 8) NOT GLOB '*[^0-9]*'),
    address BLOB NOT NULL CHECK (length(address) = 20),
    source TEXT NOT NULL CHECK (source IN ('wallet', 'schedule')),
    label TEXT CHECK (label IS NULL OR length(label) BETWEEN 1 AND 64),
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    PRIMARY KEY (chain_id, address)
) STRICT;

-- One row per incoming payment: a native ETH transfer (log_index = -1) or one ERC-20 Transfer log.
-- Several transfers in one transaction are separate rows. Confirmations update this row; they
-- never create another notification.
CREATE TABLE incoming_transfers (
    chain_id TEXT NOT NULL CHECK (chain_id GLOB 'eip155:[1-9]*' AND substr(chain_id, 8) NOT GLOB '*[^0-9]*'),
    tx_hash BLOB NOT NULL CHECK (length(tx_hash) = 32),
    log_index INTEGER NOT NULL CHECK (log_index >= -1),
    recipient BLOB NOT NULL CHECK (length(recipient) = 20),
    sender BLOB NOT NULL CHECK (length(sender) = 20),
    -- 'ETH' for native transfers, else the token contract address (0x + 40 hex, lowercase).
    asset TEXT NOT NULL CHECK (asset = 'ETH' OR (length(asset) = 42 AND asset GLOB '0x*' AND substr(asset, 3) NOT GLOB '*[^0-9a-f]*')),
    raw_amount TEXT NOT NULL CHECK (
        length(raw_amount) BETWEEN 1 AND 78 AND raw_amount NOT GLOB '*[^0-9]*' AND (raw_amount = '0' OR substr(raw_amount, 1, 1) <> '0')
    ),
    display_amount TEXT NOT NULL CHECK (length(display_amount) BETWEEN 1 AND 80),
    display_asset TEXT NOT NULL CHECK (length(display_asset) BETWEEN 1 AND 24),
    block_number INTEGER NOT NULL CHECK (block_number >= 0),
    block_hash BLOB NOT NULL CHECK (length(block_hash) = 32),
    status TEXT NOT NULL CHECK (status IN ('included', 'confirmed', 'reorged')),
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
    PRIMARY KEY (chain_id, tx_hash, log_index, recipient)
) STRICT;

CREATE INDEX incoming_transfers_unconfirmed ON incoming_transfers(chain_id, block_number) WHERE status = 'included';
CREATE INDEX incoming_transfers_by_recipient ON incoming_transfers(chain_id, recipient, block_number);

PRAGMA user_version = 3;
