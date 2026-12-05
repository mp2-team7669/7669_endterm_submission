# A saved contact's address can be changed without the PIN (STILL OPEN on main)

**Finding.** Anyone who can drive an unlocked session (someone at the computer, or script running in the webview) can rewrite a saved contact's address to their own. The user's next payment to that contact goes to them. No PIN is asked for, and nothing warns that the contact's address changed.
- At `0f0de0c`, contacts are an in-memory zustand store (`frontend/src/features/contacts/store.ts`, "a reload resets it"). `update(id, patch)` is a plain setter. Send's "To" suggestions read the same store.
- On main, contacts live in the encrypted database through the Tauri commands `add_contact` / `update_contact` (`frontend/src-tauri/src/commands/contacts.rs`). They need unlocked local storage but have **no PIN parameter**.

On main the edit also gets around "Only pay people in my address book" (`354fc4d0`), because the attacker's address becomes a saved contact.

**Impact.** Medium: future payments are redirected. **Status: OPEN at `23852de7`; there is no fix commit.** It is partly mitigated: contacts added *from chat* need an approval card (`35f7d051`) and pass a look-alike check (`7aa64e42`). Neither applies to the Address book commands.

## What `tests/report-scripts/contact-edit-no-pin/repro.mts` does

It runs offline, with no network. The attacker's address is `0x15d3…6A65` (Hardhat test account 4).
- **0f0de0c:** the checkout's own contacts store. It prints `update`'s signature from the source, `(id, patch)` with arity 2, then calls `update(id, { address: attacker })` on the first saved contact and reads the store back.
- **main:** a throwaway profile and wallet "main" with PIN 1234, then locked, with "only pay saved contacts" on. It calls the app's own command functions in this order:
  1. `add_contact("Bob")`
  2. `check_recipient(attacker)` (control: refused)
  3. `update_contact(Bob → attacker)`
  4. `list_contacts`
  5. `check_recipient(attacker)` again

  The PIN is never passed. The commands have nowhere to pass it. The command signatures are printed from `commands/contacts.rs`.

It reports **VULNERABLE** when the address was replaced without a PIN. Exit codes: **1 = VULNERABLE**, **0 = not reproduced**, **2 = could not run**.

**What was compiled for main.** The full app crate (`frontend/src-tauri`, lib `frontend_lib`) does not build here: it depends on `github.com/ethereum/zkapi` (git, not in the offline cargo cache) and the full Tauri tree (too big for ~2 GB of free RAM). `tests/report-scripts/_rust-wallet-core/make-core.mjs` builds `paws-wallet-core` instead, using the checkout's own files through symlinks: `error.rs`, `secrets/`, `wallet/` (`store.rs`, `accounts.rs`), `signing/`, `storage.rs` + `storage/`, and `commands/wallet.rs` + `commands/contacts.rs`. These are the only changes:
- `signing/mod.rs` leaves out `mod review;` and `mod vault_check;`.
- `storage.rs` leaves out 9 storage submodules (notifications, schedules, ledger, …).
- `tauri` and `specta` are no-op stubs: `#[tauri::command]`, `#[specta::specta]` and `#[derive(specta::Type)]` do nothing, `tauri::State` is a reference wrapper and `tauri::async_runtime` is a tokio runtime.
- ark-bn254, light-poseidon and chacha20poly1305 are stubs that panic if called. They are only used by privacy-pool code, which no repro calls.
- `commands::backend::Backend` is a stub that panics if called.
- The checkout's `Cargo.lock` is used.

The repro runs `cargo build -j 2 --offline` into `CARGO_TARGET_DIR=~/.cache/paws-tests/cargo-main`. The harness is `tests/report-scripts/contact-edit-no-pin/rust/repro.rs`. The first build compiles every dependency and takes several minutes. Later builds take under 1 s.

## How to run it

All commands are run from the repo root (the folder that holds `source/`, `tests/` and `docs/`), with `pnpm install`
done in `source/`. The script must start from a PAWS checkout's `backend/` folder, so that checkout's own packages are
used: the commands below `cd` there in a subshell.

```bash
# through the test runner, against source/ (this script is RPT-17)
npx tsx tests/run.mts RPT-17 --source source

# the script itself, against source/
(cd source/backend && pnpm exec tsx ../../tests/report-scripts/contact-edit-no-pin/repro.mts --paws ..)

# both commits, one verdict: the buggy commit and main, each a PAWS checkout with pnpm install done
(cd source/backend && PAWS_OLD=/path/to/PAWS-0f0de0c PAWS_MAIN=/path/to/PAWS-main pnpm exec tsx ../../tests/report-scripts/contact-edit-no-pin/repro.mts)
```

To test any other PAWS checkout, give its path: `--paws /path/to/PAWS-<commit>`, and `cd` to that checkout's `backend/`
with the script's full path instead.

## Results (2026-12-04)

| Commit | Edit | PIN asked | Effect | Exit |
|---|---|---|---|---|
| `0f0de0c` (2026-11-24) | `update("c-alice", { address: attacker })` | no | Alice → `0x15d3…6A65` | 1 |
| `23852de7` (main) | `update_contact(Bob → attacker)` | no (no parameter) | Bob → `0x15d3…6a65`. With "only contacts" on, `check_recipient(attacker)` goes from **refused** to **allowed**. | 1 |

**VERDICT: STILL VULNERABLE ON MAIN (vulnerable at both commits).** This is the correct result for an open issue. The both-commits run exits 1. Full output: `run-both.log`. Possible fixes: ask for the PIN when a contact's address is added or changed, or warn "this contact's address changed" on the next send.
