# Creating wallet "Main" overwrites wallet "main" on a case-insensitive disk (A7)

**Finding.** At `0f0de0c` each wallet is stored as `<vault>/wallets/<name>.locked` (`backend/src/wallet/ows.ts`). `makeProtected()` refuses a new name only if `listWallets()` already has the exact same string (`w.name === name`, case-sensitive). `saveWallet()` then renames a temp file onto `Main.locked`. On a case-insensitive filesystem (the Windows and macOS defaults), `Main.locked` is the same file as `main.locked`. So main's encrypted recovery phrase is replaced by the new wallet's, under the new PIN.

**Impact.** Medium, with loss of funds. Without a backup of its recovery phrase, "main" and its funds are gone.

**Fixed** at `e80ba165` (2026-11-25, "feat(wallet): complete the Rust-only wallet cutover"). In Rust, `new_wallet()` asks the filesystem whether the key file exists (`store.rs:431`, `if exists(dir, name)`). On such a disk, "Main.json" finds "main.json" and the new wallet is refused. This is a side effect of the cutover; there is no case-folding test.

## What `tests/report-scripts/wallet-name-case-overwrite/repro.mts` does

It runs offline, with no network and no root. It creates a **real** case-insensitive filesystem: a 64 MB FAT image (`mkfs.vfat`), attached and mounted through udisks (`udisksctl loop-setup` / `mount`). It checks that `probe.txt` and `PROBE.TXT` are the same file. No simulation or shim is used. Throwaway wallets go on that mount, using the checkout's own code:

| | 0f0de0c (TypeScript core) | main (Rust core) |
|---|---|---|
| 1 | `createWallet("main", 1234)` | `commands::wallet::manage("wallet.create", main, 1234)` |
| 2 (attack) | `createWallet("Main", 5678)` | `manage("wallet.create", Main, 5678)` |
| 3 | `openWallet("main")` with 1234 and 5678 | `manage("wallet.unlock", main, 1234)` |

The script lists the wallet files with their SHA-256 before and after step 2. It reports **VULNERABLE** if "Main" was created and main's key file changed, or if main no longer opens at its own address. The image is unmounted and detached at the end, even when the run fails.

Exit codes: **1 = VULNERABLE**, **0 = not reproduced**, **2 = could not run**.

**OWS addon at 0f0de0c.** `ows.ts` loads `backend/native/ows-node.node`. That worktree has neither the built addon nor the `third_party/ows-core` submodule, and it must not be modified. The script therefore redirects exactly that one path to `~/eth/paws-audit/target/paws/backend/native/ows-node.node` (change it with `OWS_NODE_ADDON`). That addon was built on 2026-11-24 from the PAWS repo's OWS, ows-core 1.4.x. It was not rebuilt from 0f0de0c's own submodule pin `947f5627`, which is not checked out. The bug is in PAWS's TypeScript name check and save, not in OWS. (`~/eth/paws-audit/target/paws` is a full clone of PAWS at `bf674be`. Earlier agents used it to build this addon (`…/tmp/ows-build`, left unfinished, not needed) and the `paws-storage` harness binary. Nothing in it was changed.)

**What was compiled for main.** The full app crate (`frontend/src-tauri`, lib `frontend_lib`) does not build here: it depends on `github.com/ethereum/zkapi` (git, not in the offline cargo cache) and the full Tauri tree (too big for ~2 GB of free RAM). `tests/report-scripts/_rust-wallet-core/make-core.mjs` builds `paws-wallet-core` instead, using the checkout's own files through symlinks: `error.rs`, `secrets/`, `wallet/` (`store.rs`, `accounts.rs`), `signing/`, `storage.rs` + `storage/`, and `commands/wallet.rs` + `commands/contacts.rs`. These are the only changes:
- `signing/mod.rs` leaves out `mod review;` and `mod vault_check;`.
- `storage.rs` leaves out 9 storage submodules (notifications, schedules, ledger, …).
- `tauri` and `specta` are no-op stubs: `#[tauri::command]`, `#[specta::specta]` and `#[derive(specta::Type)]` do nothing, `tauri::State` is a reference wrapper and `tauri::async_runtime` is a tokio runtime.
- ark-bn254, light-poseidon and chacha20poly1305 are stubs that panic if called. They are only used by privacy-pool code, which no repro calls.
- `commands::backend::Backend` is a stub that panics if called.
- The checkout's `Cargo.lock` is used.

The repro runs `cargo build -j 2 --offline` into `CARGO_TARGET_DIR=~/.cache/paws-tests/cargo-main`. The harness is `tests/report-scripts/wallet-name-case-overwrite/rust/repro.rs`. The first build compiles every dependency and takes several minutes. Later builds take under 1 s.

## How to run it

All commands are run from the repo root (the folder that holds `source/`, `tests/` and `docs/`), with `pnpm install`
done in `source/`. The script must start from a PAWS checkout's `backend/` folder, so that checkout's own packages are
used: the commands below `cd` there in a subshell.

```bash
# through the test runner, against source/ (this script is RPT-10)
npx tsx tests/run.mts RPT-10 --source source

# the script itself, against source/
(cd source/backend && pnpm exec tsx ../../tests/report-scripts/wallet-name-case-overwrite/repro.mts --paws ..)

# both commits, one verdict: the buggy commit and main, each a PAWS checkout with pnpm install done
(cd source/backend && PAWS_OLD=/path/to/PAWS-0f0de0c PAWS_MAIN=/path/to/PAWS-main pnpm exec tsx ../../tests/report-scripts/wallet-name-case-overwrite/repro.mts)
```

To test any other PAWS checkout, give its path: `--paws /path/to/PAWS-<commit>`, and `cd` to that checkout's `backend/`
with the script's full path instead.

It needs `mkfs.vfat`, `udisksctl` and a udisks policy that lets the logged-in user set up loop devices. On this desktop that works without a password prompt.

## Results (2026-12-04)

| Commit | Step 2: create "Main" | main's key file | main with its PIN 1234 | Exit |
|---|---|---|---|---|
| `0f0de0c` (2026-11-24, buggy) | created | replaced (new SHA-256; still named `main.locked`) | "Wrong PIN"; opens only with 5678, as wallet 'Main' at a different address | 1 |
| `23852de7` (main) | refused: "A wallet named 'Main' already exists." | unchanged | opens at its own address | 0 |

**VERDICT: PASS.** The overwrite works at the buggy commit and is blocked on main. The fix commit is `e80ba165`. Full output: `run-both.log`.
