# Building the PAWS .deb on Linux

This folder turns the PAWS source code into an installable Linux package:

- `ship.sh`: the whole build, the one script you run
- `package.mjs`: its last stage, the zip and the .tar.gz (also runs alone on an existing .deb build)
- `templates/`: the install scripts and READMEs that go inside the zip and the .tar.gz

One run of `ship.sh` gives you:

- `PAWS_<version>_amd64.deb`: the installer for Ubuntu, Debian, Mint and Pop!_OS
- `PAWS_<version>_linux_x86_64.tar.gz`: the same app for Linux without apt (Arch, Fedora, openSUSE)
- `PAWS_<version>_linux_x86_64.zip` (+ `.sha256`): the file to send a tester (the .deb, an install launcher and a README)

The steps below take about an hour the first time, mostly downloads and the Rust build. After that, a rebuild is step 7 only.

## What you need

- A Linux x86-64 machine. Ubuntu 22.04 or newer is the tested path. A package runs only on the same or a newer glibc,
  so building on an older distro reaches more users.
- 8 GB of RAM or more, and about 30 GB of free disk.
- Internet access for the first setup.
- The guard, tool-guard and judge models are already in this repository (`backend/assets/models/`). The PDF
  reader's files (`pnpm harness models pull docreader`) come from the team's model release, which is not part of this
  repository: set `MODEL_RELEASE` in `backend/cli/harness/models.ts` to a release you can reach with the GitHub CLI (`gh`).
- The PAWS Routstr node's URL and public key, from the node's operator. The build stops without them.

## Step by step

### 1. Get the code

```bash
git clone https://github.com/mp2-team7669/7669_endterm_submission.git
cd 7669_endterm_submission/source      # every command below runs from source/
```

### 2. Install the system libraries

```bash
sudo apt update
sudo apt install libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev patchelf build-essential curl tor
```

### 3. Install Node 25 and pnpm

The repo pins Node in `.nvmrc` and pnpm in `package.json`.

```bash
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash
source ~/.bashrc
nvm install            # reads .nvmrc
corepack enable        # gives you the pinned pnpm
```

### 4. Set up the project

```bash
pnpm bootstrap:app     # Rust (via rustup if missing), the workspace packages, the app's assets
pnpm doctor            # every line should be OK; fix whatever it names before going on
```

### 5. Download the PDF reader's files

The guard, tool-guard and judge models are already in `backend/assets/models/`. Only the PDF reader's files are
downloaded (see "What you need" for `MODEL_RELEASE`):

```bash
gh auth login                                  # once, with an account that can see the model release
pnpm harness models pull docreader             # the PDF reader's PDFium and OCR files
```

The download is kept only if its SHA-256 matches the pinned value.

### 6. Set up the zkAPI route (the default AI route)

Create `.env.local` in the repo root with the two values from the node's operator:

```bash
PAWS_ROUTSTR_URL=https://...
PAWS_ROUTSTR_PUBKEY=...
```

Then build the route's driver (once; again only when the route's pinned commit changes):

```bash
pnpm --filter @paws/core build:routstr
```

Only these two lines of `.env.local` go into the package. **No API key is ever packaged**: testers enter their own
NEAR AI, OpenRouter and web search keys in the app's Settings.

### 7. Build

Close heavy apps first (VS Code, browsers): the Rust release build needs most of the RAM.

```bash
pnpm test                          # optional but recommended: green before a ship
build/linux/ship.sh
```

The script runs four stages and prints `==> 1/4` … `==> 4/4` as it goes:

1. Stages the sandboxed PDF reader, the reminders daemon, the Node bridge and its own Node (`paws-node`).
2. Builds the app and the .deb. This uses one build job under a 6 GB memory cap, so it is slow (30-60 min) but
   doesn't freeze the machine.
3. Checks the result: every pinned reader file, the packaged reader sandboxing itself and reading a test PDF, and the
   packaged bridge starting on its own and answering.
4. Writes the zip and the .tar.gz (`package.mjs`).

If your machine has less memory free, lower the cap: `PAWS_BUILD_MEM=4500M build/linux/ship.sh`.

### 8. Find the output

```text
frontend/src-tauri/target/release/bundle/deb/PAWS_<version>_amd64.deb
frontend/src-tauri/target/release/bundle/PAWS_<version>_linux_x86_64.zip        ← send this to testers
frontend/src-tauri/target/release/bundle/PAWS_<version>_linux_x86_64.zip.sha256
frontend/src-tauri/target/release/bundle/PAWS_<version>_linux_x86_64.tar.gz
```

### 9. Install and try it

```bash
sudo apt remove paws               # only if an older PAWS is installed
sudo apt install ./frontend/src-tauri/target/release/bundle/deb/PAWS_*_amd64.deb
```

Open PAWS from the applications menu. A quick check: set the device password, create a wallet, verify the phrase,
check the Sepolia balance, then ask something in chat.

If the menu still shows an old icon: `sudo gtk-update-icon-cache -f /usr/share/icons/hicolor`.

## When something goes wrong

| What you see | What to do |
|---|---|
| The build is killed or the screen freezes | Close other apps and run again with a lower cap (`PAWS_BUILD_MEM=4500M`). |
| The build stops on `PAWS_ROUTSTR_URL` / `PAWS_ROUTSTR_PUBKEY` | Step 6: both lines must be in `.env.local`. |
| Stage 3 says a reader file is missing | Run `pnpm harness models pull docreader` again (step 5). |
| `models pull docreader` fails | `gh auth status`: the logged-in account must be able to see `MODEL_RELEASE`. |
| The installed app opens, but chat never answers | Check that `tor` is installed, then read the app's log with `journalctl --user -e`. |
