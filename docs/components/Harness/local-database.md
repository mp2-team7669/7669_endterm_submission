# PAWS Local Database


![Wallet Unlocking Image](images/local-database.png)


## Scope

This Report details the information that is stored locally on a laptop. On the User's laptop there is a local database. Each profile has an encrypted SQLite database (wallet.db, 38 tables) and encrypted key files. As there is no server, the chain is the record of what happened. Local storage is for information that the chain can't give back (for example: safety settings, warnings, Spending Limits, Contact Book, alerts) and also for the wallets' transaction logs.

## Goals

- Nothing readable gets stored on the disk. The write-ahead-log, database, and freed pages are all encrypted.
- Signing a transaction needs a 4 digit pin. An unlocked DB is not enough
- Only the Rust can open the database since it has the key and a connection to wallet.db. The webview and the agent never get either, so they can't run SQL.
- There is neither a server nor indexer. Instead, the wallet accesses the chain directly. There is never an external source which contains a list of the users' addresses.
- Crash-safe sends: every transaction is recorded before it is broadcast, so a crash doesn't lose track of a payment or cause it to be sent twice

## Overview

### Diagram


### Unlock

- The device password is used to unlock the database. Firstly, this is converted into a key via Argon2id which is then used to decrypt a random 256 bit database key. This key, which is encrypted and stored in account.json, is used by SQLCipher. When the password changes, the database key is simply re-wrapped.
- Signing uses a second, separate lock. The seed file is encrypted with the PIN, so signing needs it even when the database is unlocked 

### Checks when it opens

- The database refuses to open without encryption. so there's no plain SQLite fallback
- It checks every page's integrity before migrating, and migrations roll back unless every check passes
- SQL logging is turned off, so that the key does not appear in any logs.

### Lock

- The database key only exists in the memory of the running Rust core and is never written to disk unencrypted.
- It is held in a buffer that is overwritten with zeros when the key is dropped, auto-lock or manual lock, or after 3 wrong PINs, which locks the whole profile
- After that, the database stays unreadable until the password is entered again

## Design Choices

### Whole-database encryption

- SQLCipher encrypts the entire file, including every table, index, write-ahead-log entry and freed page.
- Nothing has to be encrypted field by field, so SQL constraints and indexes keep working as normal.
- We did not encrypt individual fields, because that needs code for every column and still leaves table names and row counts readable.

### Random database key, wrapped by the password

- When the user updates their password, only the 32-byte key is re-wrapped. The database itself is not re-encrypted.
- Regardless of the strength of the password, the key is always of maximum strength.
- However, previous versions of the database can still be accessed using the previously set password.

### Seed kept outside the database

- The seed is stored in its own file, encrypted with the PIN. It is decrypted for one signature and then wiped.
- So even with the database unlocked, or with the UI compromised, nothing can be signed without the PIN.

### Chat memory in RAM only

- Messages, model replies and amounts are never written to disk.
- The disadvantage to this is that this information is not retained if the wallet is locked or restarted.

### Chat can't change protected data on its own

- A contact is saved only when the user clicks the Save button on a contact card, and its values are checked again before saving.
- Safety settings can't be relaxed from chat by itself, it needs user's confirmation, and turning off "only contacts" needs the device password.
- There is an additional verification stage for the user.

### Transaction recorded before broadcast

- Rust refuses to broadcast a transaction unless its hash is saved first. So a crash can't lose track of a payment or cause it to be sent twice.

### Incoming payments found by local scanning

- As the wallet directly analyses the chain, there is no indexer and so no external source obtains knowledge of the users' addresses.
- New transfers, their notifications and the scan position are saved together, so that each notification appears exactly once
- However, compared to an indexer, the wallet's scan process is less rapid. In addition, a Tor circuit must be established for each observed address.

## In and Out

### What is stored where

- **wallet.db:** contacts, safety settings, preferences, the user's API keys, sent and received transactions with their status, notifications and price alerts. Payment links, gifts and the ledger are also kept here. It is encrypted, and the Rust core reads it when it validates the transactions.
- **wallet-keys/:** the seed, and an additional encrypted file with the wallet's accounts and stealth viewing key.
- **account.json:** only the salt, Argon2id settings and encrypted key for accessing. Neither the password nor its hash is saved.
- **zkapi/ journals:** privacy-pool notes, which are encrypted with a key derived from the database key.
- **Worker memory:** chat memory and a lookup table which converts fake names and addresses into actual ones. This is reset each time a new chat is begun, and also clears on locking and restarting the computer.
- **reminders.db:** reminders have their own encrypted database, with its key in the OS keychain. Reminders can fire while PAWS is closed, so there is no chance to ask for the password.
- **Webview local storage:** UI settings such as theme, auto-lock time and the last opened profile, plus the hash of the last privacy-pool deposit.
- **Not stored:** Account balances are never saved. Instead, they are always obtained from the chain.

### What leaves the laptop

- **AI model (NEAR AI or OpenRouter):** a masked prompt and a masked summary of the last 8 turns. Before sending, information such as names, addresses, amounts, keys and contacts are converted into masked data.
- **Web search (over Tor):** the search query. Searches involving an address, transaction hash or section of a recovery phrase are not allowed.
- **Ethereum RPC (over Tor):** transaction hashes, watched addresses and the address of a contact being checked. As each address has its own Tor circuit, the service cannot associate these with one another.
- **Price feeds (over Tor):** public price requests only. The user's alert levels stay on the laptop.
- **OS notifications:** the notification text, which can include amounts.
- **Public chain:** the sender, recipient and amount of every signed transaction, as with any wallet. Contact names, labels and gift codes never go on chain.
- **Logs:** fixed messages only. No keys and no values.
