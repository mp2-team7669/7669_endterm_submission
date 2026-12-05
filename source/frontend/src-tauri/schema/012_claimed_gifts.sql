-- Claimed gift links (research/scopes/25-gift-links.md): one row per gift swept into this wallet.
-- Never the key, the code or the link.
CREATE TABLE claimed_gifts (
    wallet TEXT NOT NULL CHECK (length(wallet) BETWEEN 1 AND 64),
    gift_address BLOB NOT NULL CHECK (length(gift_address) = 20),
    to_address BLOB NOT NULL CHECK (length(to_address) = 20),
    amount_wei TEXT NOT NULL CHECK (
        length(amount_wei) BETWEEN 1 AND 78 AND amount_wei NOT GLOB '*[^0-9]*'
    ),
    protected INTEGER NOT NULL CHECK (protected IN (0, 1)),
    claim_tx_hash BLOB NOT NULL CHECK (length(claim_tx_hash) = 32),
    claimed_at INTEGER NOT NULL CHECK (claimed_at >= 0),
    PRIMARY KEY (wallet, claim_tx_hash),
    UNIQUE (wallet, gift_address)
) STRICT;

PRAGMA user_version = 12;
