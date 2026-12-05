-- Schema v17: the account a scheduled payment was created from. Payments still come from the wallet's
-- agent account through its session key (account_address / payer_address, v7); this column is only
-- which of the user's accounts the schedule belongs to, so each account's screens list its own.
-- NULL for schedules made before v17 (the creating account was never stored): shown on every account
-- of their wallet.
ALTER TABLE schedule_authorizations ADD COLUMN owner_address BLOB
    CHECK (owner_address IS NULL OR length(owner_address) = 20);

PRAGMA user_version = 17;
