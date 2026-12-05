# Building the PAWS installer on Windows

This folder turns the PAWS source code into a Windows installer:

- `ship.ps1`: the whole build, the one script you run

One run of `ship.ps1` gives you, in `frontend/src-tauri/target/release/bundle/`:

- `nsis/PAWS_<version>_x64-setup.exe` (+ `.sha256`): the installer to send a tester
- `msi/PAWS_<version>_x64_en-US.msi` (+ `.sha256`): the same app as an MSI, for managed installs

Each is about 1 GB: it carries Node, the Node bridge, Tor, the local models and the sandboxed invoice reader.

It is a **test build**: Settings → Dev tools and the webview inspector stay, and the PR badge goes (`PAWS_SHIP=1`,
feature `ship-devtools`). `pnpm bundle` builds the locked-down release instead.

Windows has **no zkAPI route** (the app hides it there, `frontend/src/lib/phone.ts` `NO_ZKAPI`), so the package leaves
it out: no `build:routstr`, no `PAWS_ROUTSTR_*` lines in `.env.local`. The model goes through the user's own NEAR AI or
OpenRouter key, set in Settings.

## What you need

- Windows 10 or 11, x64.
- 16 GB of RAM, with about 8 GB free while the Rust build runs, and about 30 GB of free disk.
- **Visual Studio Build Tools** with "Desktop development with C++" (the MSVC linker and the Windows SDK).
- **WebView2 Runtime** (already on Windows 11).
- **Git**, **Node** (the version in `.nvmrc`) and **pnpm** (`corepack enable`).
- **Strawberry Perl** (`winget install StrawberryPerl.StrawberryPerl`), to build OpenSSL. Git's own Perl can't (it
  lacks `Locale::Maketext::Simple`), so run the script from PowerShell, not Git Bash, or set
  `$env:OPENSSL_SRC_PERL = "C:\Strawberry\perl\bin\perl.exe"`.
- The guard, tool-guard and judge models are already in this repository (`backend/assets/models/`). The PDF
  reader's files (`pnpm harness models pull docreader`) come from the team's model release, which is not part of this
  repository: set `MODEL_RELEASE` in `backend/cli/harness/models.ts` to a release you can reach with the GitHub CLI (`gh`).

## Step by step

### 1. Get the code

```powershell
git clone https://github.com/mp2-team7669/7669_endterm_submission.git
cd 7669_endterm_submission\source     # every command below runs from source\
```

### 2. Set up the project

```powershell
pnpm bootstrap:app     # Rust (via rustup if missing), the workspace packages, the app's assets, the pinned Tor
pnpm doctor            # every line should be OK; fix whatever it names before going on
```

### 3. Pull the PDF reader's files

The guard, tool-guard and judge models are already in `backend/assets/models/`; only the reader's files are downloaded:

```powershell
pnpm harness models pull docreader
```

### 4. Build

Close heavy apps first (video editors, browsers, VS Code): the Rust build of the app crate needs most of the free
memory.

```powershell
powershell -ExecutionPolicy Bypass -File build\windows\ship.ps1
```

What it does, in order:

1. **Stages** the document reader, the reminders daemon, the Node bridge and `paws-node`
   (`scripts/bundle-docreader.mjs --stage`).
2. **Builds** the MSI and the NSIS installer with `tauri build`. To fit in memory it turns off LTO, uses 256 codegen
   units, runs 4 jobs and builds the app crate at opt-level 1 (its dependencies, the crypto included, keep opt-level 3).
3. **Checks** the bundle: every pinned reader file is there (`--check`).
4. **Writes** a `.sha256` beside each installer.

The first build takes about an hour; later ones reuse the compiled dependencies.

**"rustc-LLVM ERROR: out of memory":** close more apps, or run with one job:

```powershell
$env:PAWS_BUILD_JOBS = 1; powershell -ExecutionPolicy Bypass -File build\windows\ship.ps1
```

`systeminfo` shows "Virtual Memory: Available"; below about 10 GB the build is likely to fail.

## Install and check

Run the setup `.exe` (or `msiexec /i PAWS_<version>_x64_en-US.msi`). Windows SmartScreen warns because the installer
isn't code-signed: More info → Run anyway. Compare the file with its `.sha256` first:

```powershell
(Get-FileHash -Algorithm SHA256 PAWS_0.1.0_x64-setup.exe).Hash.ToLower()
```
