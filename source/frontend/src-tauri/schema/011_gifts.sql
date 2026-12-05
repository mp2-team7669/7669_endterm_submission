-- Gift links (research/scopes/25-gift-links.md): one row per gift a wallet funded.
-- Never the key, the code or the link. The key is derived again from the wallet's root
-- (m/44'/60'/20567'/3'/<gift_index>') when the gift is shared again or taken back.
CREATE TABLE gifts (
    wallet TEXT NOT NULL CHECK (length(wallet) BETWEEN 1 AND 64),
    gift_index INTEGER NOT NULL CHECK (gift_index >= 0 AND gift_index < 2147483648),
    address BLOB NOT NULL UNIQUE CHECK (length(address) = 20),
    amount_wei TEXT NOT NULL CHECK (
        length(amount_wei) BETWEEN 1 AND 78 AND amount_wei NOT GLOB '*[^0-9]*'
    ),
    protected INTEGER NOT NULL CHECK (protected IN (0, 1)),
    fund_tx_hash BLOB CHECK (fund_tx_hash IS NULL OR length(fund_tx_hash) = 32),
    status TEXT NOT NULL CHECK (status IN ('funded', 'claimed', 'taken_back')),
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    expires_at INTEGER NOT NULL CHECK (expires_at >= created_at),
    PRIMARY KEY (wallet, gift_index)
) STRICT;

PRAGMA user_version = 11;
