-- Schema v10: price alerts from chat (goal 261130-price-alerts). Applied in ONE transaction with any
-- earlier missing step; a failure rolls back.
--
-- 1. price_alerts: one row per alert the user created by pressing Create on a chat card. Checked by
--    the native scheduler while the app is open; an alert fires once (status 'fired') and is kept.
-- 2. notifications is rebuilt to allow the category 'price' and the resource type 'price_alert'
--    (SQLite cannot change a CHECK in place). Every column, row and index is kept as it was.

CREATE TABLE price_alerts (
    id TEXT PRIMARY KEY NOT NULL CHECK (length(id) = 32 AND id NOT GLOB '*[^0-9a-f]*'),
    token TEXT NOT NULL CHECK (token IN ('ETH', 'WETH', 'USDC', 'USDT', 'DAI')),
    direction TEXT NOT NULL CHECK (direction IN ('below', 'above')),
    -- Exact decimal text in `currency`, > 0: at most 12 integer and 8 fraction digits, no leading zeros.
    threshold TEXT NOT NULL CHECK (
        length(threshold) BETWEEN 1 AND 21
        AND threshold GLOB '[0-9]*'
        AND threshold NOT GLOB '*[^0-9.]*'
        AND threshold NOT GLOB '*.*.*'
        AND threshold NOT GLOB '*.'
        AND (threshold GLOB '0.*' OR substr(threshold, 1, 1) <> '0')
    ),
    currency TEXT NOT NULL CHECK (currency IN ('USD', 'INR')),
    status TEXT NOT NULL CHECK (status IN ('active', 'fired', 'deleted')),
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
    -- When the price was last compared (the catch-up on reopen covers the gap since then).
    last_checked_at INTEGER CHECK (last_checked_at IS NULL OR last_checked_at >= created_at),
    fired_at INTEGER CHECK (fired_at IS NULL OR fired_at >= created_at),
    -- The price that fired it, as shown in the notification (decimal text in `currency`).
    fired_price TEXT CHECK (fired_price IS NULL OR (length(fired_price) BETWEEN 1 AND 32 AND fired_price NOT GLOB '*[^0-9.]*')),
    CHECK ((status = 'fired') = (fired_at IS NOT NULL AND fired_price IS NOT NULL))
) STRICT;

CREATE INDEX price_alerts_active ON price_alerts(created_at) WHERE status = 'active';

ALTER TABLE notifications RENAME TO notifications_v9;

CREATE TABLE notifications (
    id TEXT PRIMARY KEY NOT NULL CHECK (length(id) BETWEEN 1 AND 64),
    event_id TEXT NOT NULL UNIQUE CHECK (
        length(event_id) BETWEEN 1 AND 200 AND event_id NOT GLOB '*[^A-Za-z0-9:._-]*'
    ),
    type TEXT NOT NULL CHECK (
        length(type) BETWEEN 3 AND 64 AND type NOT GLOB '*[^a-z0-9._]*'
    ),
    category TEXT NOT NULL CHECK (category IN ('transaction', 'receive', 'schedule', 'swap', 'security', 'price')),
    priority TEXT NOT NULL CHECK (priority IN ('normal', 'important')),
    title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
    message TEXT NOT NULL CHECK (length(message) BETWEEN 1 AND 500),
    network_id TEXT CHECK (network_id IS NULL OR (
        network_id GLOB 'eip155:[1-9]*' AND substr(network_id, 8) NOT GLOB '*[^0-9]*'
    )),
    wallet_address BLOB CHECK (wallet_address IS NULL OR length(wallet_address) = 20),
    tx_hash BLOB CHECK (tx_hash IS NULL OR length(tx_hash) = 32),
    resource_type TEXT CHECK (resource_type IS NULL OR resource_type IN (
        'transaction', 'schedule', 'occurrence', 'authorization', 'swap', 'incoming_transfer', 'price_alert'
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

INSERT INTO notifications SELECT * FROM notifications_v9;
DROP TABLE notifications_v9;

CREATE INDEX notifications_by_time ON notifications(created_at DESC, id);
CREATE INDEX notifications_by_category ON notifications(category, created_at DESC);
CREATE INDEX notifications_by_network ON notifications(network_id, created_at DESC);
CREATE INDEX notifications_unread ON notifications(created_at DESC) WHERE read_at IS NULL AND dismissed_at IS NULL;
CREATE INDEX notifications_delivery_pending ON notifications(created_at) WHERE delivery_state = 'pending';

PRAGMA user_version = 10;
