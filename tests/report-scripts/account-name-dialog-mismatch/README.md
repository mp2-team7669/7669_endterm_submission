# The account-name dialog accepts names the backend rejects (C5, STILL OPEN on main)

**Finding.** `NameDialog.tsx` (`frontend/src/features/wallet/components/NameDialog.tsx`, identical at both commits) checks only three things: the name is not empty, it has at most 32 UTF-16 units, and it is not already taken. The backend's rule is stricter: letters, digits, space, `_`, `.` and `-` only.
- `0f0de0c`: `LABEL_RE` in `backend/src/wallet/accounts.ts:19`.
- main: Rust `validate_label` in `frontend/src-tauri/src/wallet/store.rs:186-194`.

So "Mom's" or "💰" passes the dialog, the save fails afterwards, and the reopened dialog shows the old name.

**Impact.** Low, a correctness bug. **Status: OPEN at `23852de7`; there is no fix commit.**

## What `repro.mts` does

It runs offline. For each name, it runs both of the checkout's validators:
- **Dialog:** renders the checkout's own `NameDialog` with react-dom/server, with the name filled in, and reads whether the confirm button is enabled (`disabled={!!error || busy}`). The CSS modules are stubbed and `@/` is resolved to `frontend/src`.
- **Backend:** adds an account with that label to a throwaway wallet.
  - 0f0de0c: `createWallet` + `addAccount` on OWS, in a temp vault. The addon is redirected as in `../wallet-name-case-overwrite/README.md`.
  - main: `commands::wallet::manage("wallet.create")` + `manage("wallet.addAccount")` in Rust.

A **MISMATCH** is a name the dialog accepts and the backend rejects. The controls are "Savings" (both must accept), "" and a 33-letter name (the dialog must refuse). Exit codes: **1 = VULNERABLE**, **0 = not reproduced**, **2 = could not run**.

**What was compiled for main.** The full app crate (`frontend/src-tauri`, lib `frontend_lib`) does not build here: it depends on `github.com/ethereum/zkapi` (git, not in the offline cargo cache) and the full Tauri tree (too big for ~2 GB of free RAM). `../_rust-wallet-core/make-core.mjs` builds `paws-wallet-core` instead, using the checkout's own files through symlinks: `error.rs`, `secrets/`, `wallet/` (`store.rs`, `accounts.rs`), `signing/`, `storage.rs` + `storage/`, and `commands/wallet.rs` + `commands/contacts.rs`. These are the only changes:
- `signing/mod.rs` leaves out `mod review;` and `mod vault_check;`.
- `storage.rs` leaves out 9 storage submodules (notifications, schedules, ledger, …).
- `tauri` and `specta` are no-op stubs: `#[tauri::command]`, `#[specta::specta]` and `#[derive(specta::Type)]` do nothing, `tauri::State` is a reference wrapper and `tauri::async_runtime` is a tokio runtime.
- ark-bn254, light-poseidon and chacha20poly1305 are stubs that panic if called. They are only used by privacy-pool code, which no repro calls.
- `commands::backend::Backend` is a stub that panics if called.
- The checkout's `Cargo.lock` is used.

The repro runs `cargo build -j 2 --offline` into `CARGO_TARGET_DIR=~/.cache/paws-tests/cargo-main`. The harness is `rust/repro.rs`. The first build compiles every dependency and takes several minutes. Later builds take under 1 s.

## How to run it

```bash
cd ~/eth/PAWS-23852de7/backend
pnpm exec tsx ~/eth/paws-audit/runs/account-name-dialog-mismatch/repro.mts                 # both commits, one verdict
pnpm exec tsx ~/eth/paws-audit/runs/account-name-dialog-mismatch/repro.mts --paws <checkout> # one commit
```

## Results (2026-12-04)

| Name | Dialog (both commits) | Backend at `0f0de0c` | Backend at `23852de7` (main) |
|---|---|---|---|
| Savings (control) | accepts | accepts | accepts |
| Mom's | accepts | **rejects** | **rejects** |
| 💰 | accepts | **rejects** | **rejects** |
| Café ☕ | accepts | **rejects** | **rejects** |
| Rent/Bills | accepts | **rejects** | **rejects** |
| "" (control) | refuses | accepts (default "Account N") | accepts (default "Account N") |
| 33 × x (control) | refuses | rejects | rejects |

Both commits exit 1. **VERDICT: STILL VULNERABLE ON MAIN (vulnerable at both commits).** This is the correct result for an open issue. Full output: `run-both.log`. Possible fix: apply the same character rule in the dialog, and count length the way Rust does (characters, not UTF-16 units).
