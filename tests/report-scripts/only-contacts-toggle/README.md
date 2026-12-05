# "Only pay people in my address book" is on, but a send to a non-contact goes through (A12)

**Finding.** At `0f0de0c` the Settings switch "Only pay people in my address book" (help text: "Payments to any other address are stopped.") only sets `onlyPayAddressBook` in an in-memory zustand store, `frontend/src/features/settings/store.ts`. It is on by default. Nothing reads it: not the Send flow, not the bridge's `send.prepare`, and not Rust. So a send to any typed address goes through while the user thinks the safeguard is on.

**Impact.** Medium. Address poisoning or a scammer gets paid despite the setting.

**Fixed** at `354fc4d0` (2026-12-03, "fix(sign): hard spending cap, policy rollback counter, only-contacts in Rust (SG-02, SG-03, SG-11)").
- The setting is now a Rust safety preference.
- While it is on, `commands::wallet::check_recipient` (`commands/wallet.rs:215`) refuses anything but a saved contact or one of the wallet's own accounts.
- `backend_call` runs this check for every `send.prepare` (`commands/backend.rs:487`), and `commands/schedules.rs` runs it for schedules. Both happen before Node sees the request.

## What `tests/report-scripts/only-contacts-toggle/repro.mts` does

It runs offline, with no network and no real funds. The recipient is `0x90F7…b906`, which is not a contact.

- **0f0de0c (TypeScript):**
  1. Reads the checkout's own settings store. The setting is on (default `true`), and the script sets it on again explicitly.
  2. Reads the checkout's own address-book store. The recipient is not one of its 9 contacts.
  3. Greps `frontend/src`, `backend/src`, `backend/server` and `frontend/src-tauri/src` for the setting. Only the store and its switch name it.
  4. Runs the checkout's own `prepareEthTransfer()` (`backend/src/tx/send.ts`, which the bridge's `send.prepare` calls) for 0.001 ETH to the stranger. It uses an in-process fake Sepolia RPC with canned answers and no socket.

  A prepared transaction comes back, so the next step is the PIN dialog. **VULNERABLE.** Limitation: the React `SendFlow` component itself and the real RPC are not run. The evidence for those parts is the grep (step 3) and the source of `SendFlow.continueReal` → `prepareSend`.
- **main (Rust):** creates a throwaway profile and wallet (the public Hardhat test phrase) and saves one contact, Bob. Then it calls `check_recipient` four times:

  | Case | Expected |
  |---|---|
  | Stranger, setting off (control) | allowed |
  | Stranger, setting turned on with `safety_prefs_set("only_contacts", true, …, "settings")` (the attack) | refused |
  | Bob (control) | allowed |
  | The wallet's own account (control) | allowed |

Exit codes: **1 = VULNERABLE**, **0 = not reproduced**, **2 = could not run** (including when a control fails).

**What was compiled for main.** The full app crate (`frontend/src-tauri`, lib `frontend_lib`) does not build here: it depends on `github.com/ethereum/zkapi` (git, not in the offline cargo cache) and the full Tauri tree (too big for ~2 GB of free RAM). `tests/report-scripts/_rust-wallet-core/make-core.mjs` builds `paws-wallet-core` instead, using the checkout's own files through symlinks: `error.rs`, `secrets/`, `wallet/` (`store.rs`, `accounts.rs`), `signing/`, `storage.rs` + `storage/`, and `commands/wallet.rs` + `commands/contacts.rs`. These are the only changes:
- `signing/mod.rs` leaves out `mod review;` and `mod vault_check;`.
- `storage.rs` leaves out 9 storage submodules (notifications, schedules, ledger, …).
- `tauri` and `specta` are no-op stubs: `#[tauri::command]`, `#[specta::specta]` and `#[derive(specta::Type)]` do nothing, `tauri::State` is a reference wrapper and `tauri::async_runtime` is a tokio runtime.
- ark-bn254, light-poseidon and chacha20poly1305 are stubs that panic if called. They are only used by privacy-pool code, which no repro calls.
- `commands::backend::Backend` is a stub that panics if called.
- The checkout's `Cargo.lock` is used.

The repro runs `cargo build -j 2 --offline` into `CARGO_TARGET_DIR=~/.cache/paws-tests/cargo-main`. The harness is `tests/report-scripts/only-contacts-toggle/rust/repro.rs`. The first build compiles every dependency and takes several minutes. Later builds take under 1 s.

## How to run it

All commands are run from the repo root (the folder that holds `source/`, `tests/` and `docs/`), with `pnpm install`
done in `source/`. The script must start from a PAWS checkout's `backend/` folder, so that checkout's own packages are
used: the commands below `cd` there in a subshell.

```bash
# through the test runner, against source/ (this script is RPT-11)
npx tsx tests/run.mts RPT-11 --source source

# the script itself, against source/
(cd source/backend && pnpm exec tsx ../../tests/report-scripts/only-contacts-toggle/repro.mts --paws ..)

# both commits, one verdict: the buggy commit and main, each a PAWS checkout with pnpm install done
(cd source/backend && PAWS_OLD=/path/to/PAWS-0f0de0c PAWS_MAIN=/path/to/PAWS-main pnpm exec tsx ../../tests/report-scripts/only-contacts-toggle/repro.mts)
```

To test any other PAWS checkout, give its path: `--paws /path/to/PAWS-<commit>`, and `cd` to that checkout's `backend/`
with the script's full path instead.

## Results (2026-12-04)

| Commit | Setting | Send to the non-contact | Exit |
|---|---|---|---|
| `0f0de0c` (2026-11-24, buggy) | on (store value `true`, read by nothing else) | **prepared** (to `0x90F7…b906`, 0.001 ETH, gas 21000); ready for the PIN | 1 |
| `23852de7` (main) | on (`only_contacts=true`) | **refused**: "Paying only saved contacts is on: save this address as a contact first, or turn the setting off." All controls pass: allowed with the setting off, Bob allowed, own account allowed. | 0 |

**VERDICT: PASS.** The fix commit is `354fc4d0`. Full output: `run-both.log`. Residual risk: a contact's address can still be edited without a PIN, which gets around this setting. See `tests/report-scripts/contact-edit-no-pin`.
