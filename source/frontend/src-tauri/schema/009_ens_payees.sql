-- Where each ENS name pointed the last time this wallet signed a payment to it (scope 24). A later
-- review warns when the same name points somewhere else (record changed, owner's key stolen, name
-- expired and registered again), and compares new names against these for look-alikes. Written
-- only by the wallet core, after it signs a reviewed send whose recipient it resolved itself.
CREATE TABLE ens_payees (
    chain_id TEXT NOT NULL CHECK (chain_id GLOB 'eip155:[0-9]*'),
    name TEXT NOT NULL CHECK (length(CAST(name AS BLOB)) BETWEEN 5 AND 255 AND name GLOB '?*.eth'),
    address BLOB NOT NULL CHECK (length(address) = 20),
    paid_at INTEGER NOT NULL CHECK (paid_at >= 0),
    PRIMARY KEY (chain_id, name)
) STRICT, WITHOUT ROWID;

PRAGMA user_version = 9;
