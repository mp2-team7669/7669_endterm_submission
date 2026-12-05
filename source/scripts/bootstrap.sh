#!/usr/bin/env bash
# PAWS one-time machine setup.
# Installs everything the repo needs that npm/pnpm cannot install by itself:
#   system libraries for Tauri, Perl (SQLCipher's OpenSSL build), Rust (+ rustfmt, clippy), Git LFS,
#   uv (Python), pnpm (no Corepack needed), gitleaks (CI secret scan), whisper.cpp + ffmpeg (voice input),
#   the Rust cross-check targets and the document reader's PDFium + OCR files (PDF invoices in chat),
# then installs all project dependencies (JS, Rust crates, Python), builds the terminal wallet
# helper, checks the local security models (tracked in git) and offers to download the voice models.
#
# Usage:   pnpm bootstrap                 (or: bash scripts/bootstrap.sh)
#          On Windows (Git Bash) this hands over to scripts/bootstrap.ps1.
# Options: --app-only      only what's needed to run the app (no Python/training, no training
#                          files checked out, only the app's LFS model files downloaded)
#          --skip-system   don't install OS packages (no sudo)
#          --skip-python   don't set up training/ (Python)
#          --yes           don't ask before using sudo (never downloads models: they need a typed yes)
#
# Safe to run again. Cargo refreshes the terminal wallet helper when its sources change.

set -euo pipefail

SKIP_SYSTEM=0
SKIP_PYTHON=0
APP_ONLY=0
ASSUME_YES=0
for arg in "$@"; do
  case "$arg" in
    --skip-system) SKIP_SYSTEM=1 ;;
    --skip-python) SKIP_PYTHON=1 ;;
    --app-only)    APP_ONLY=1; SKIP_PYTHON=1 ;;
    --yes|-y)      ASSUME_YES=1 ;;
    -h|--help)     sed -n '2,18p' "$0"; exit 0 ;;
    *) echo "Unknown option: $arg (see --help)"; exit 2 ;;
  esac
done

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

bold()  { printf '\n\033[1m==> %s\033[0m\n' "$*"; }
ok()    { printf '    \033[32m✓\033[0m %s\n' "$*"; }
warn()  { printf '    \033[33m!\033[0m %s\n' "$*"; }
fail()  { printf '\n\033[31m✗ %s\033[0m\n' "$*" >&2; exit 1; }
have()  { command -v "$1" >/dev/null 2>&1; }

confirm() {
  [[ $ASSUME_YES -eq 1 ]] && return 0
  read -r -p "    $1 [Y/n] " reply
  [[ -z "$reply" || "$reply" =~ ^[Yy] ]]
}

ensure_uv() {
  if ! have uv && [[ -x "$HOME/.local/bin/uv" ]]; then export PATH="$HOME/.local/bin:$PATH"; fi
  if ! have uv; then
    warn "uv not found; installing"
    curl -LsSf https://astral.sh/uv/install.sh | sh
    export PATH="$HOME/.local/bin:$PATH"
  fi
  ok "$(uv --version)"
}

# ---------------------------------------------------------------- OS detection
OS="$(uname -s)"
case "$OS" in
  Linux)
    if [[ -f /etc/os-release ]] && grep -qiE '^(ID|ID_LIKE)=.*(debian|ubuntu)' /etc/os-release; then
      PLATFORM=debian
    elif [[ -f /etc/os-release ]] && grep -qiE '^(ID|ID_LIKE)=.*fedora' /etc/os-release; then
      PLATFORM=fedora
    elif [[ -f /etc/os-release ]] && grep -qiE '^(ID|ID_LIKE)=.*arch' /etc/os-release; then
      PLATFORM=arch
    else
      PLATFORM=linux-other
    fi ;;
  Darwin) PLATFORM=macos ;;
  MINGW*|MSYS*|CYGWIN*)
    # Git Bash on Windows: hand over to the PowerShell script, which can use winget.
    PS_ARGS=()
    [[ $SKIP_SYSTEM -eq 1 ]] && PS_ARGS+=(-SkipSystem)
    [[ $SKIP_PYTHON -eq 1 ]] && PS_ARGS+=(-SkipPython)
    [[ $ASSUME_YES  -eq 1 ]] && PS_ARGS+=(-Yes)
    [[ $APP_ONLY    -eq 1 ]] && PS_ARGS+=(-AppOnly)
    PS_BIN=powershell.exe
    command -v pwsh.exe >/dev/null 2>&1 && PS_BIN=pwsh.exe
    echo "Windows detected (Git Bash): running scripts/bootstrap.ps1 with $PS_BIN"
    exec "$PS_BIN" -NoProfile -ExecutionPolicy Bypass -File "scripts/bootstrap.ps1" "${PS_ARGS[@]+"${PS_ARGS[@]}"}" ;;
  *) fail "Unsupported OS '$OS'." ;;
esac
bold "PAWS setup ($PLATFORM)$([[ $APP_ONLY -eq 1 ]] && echo ', app only')"

# ---------------------------------------------------------------- Node + pnpm
bold "Node.js and pnpm"
# 24.5+: the Routstr route's driver runs with --use-env-proxy (backend/src/llm/routstr.ts); .nvmrc pins the team's 25
have node || fail "Node.js is not installed. Install Node 24.5+ (e.g. 'nvm install' reads .nvmrc), then re-run."
node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>24||(a===24&&b>=5)?0:1)' \
  || fail "Node $(node -v) is too old; PAWS needs Node 24.5 or newer ('nvm install' reads .nvmrc)."
ok "node $(node -v)"

# pnpm version comes from package.json "packageManager" so everyone matches
PNPM_SPEC="$(node -p 'require("./package.json").packageManager || "pnpm@latest"')"
if ! have pnpm && [[ -x "$HOME/.local/share/pnpm/pnpm" ]]; then
  export PATH="$HOME/.local/share/pnpm:$PATH"   # standalone install, not yet on PATH
fi
if ! have pnpm; then
  # Corepack is no longer bundled with Node 25+, so install pnpm directly.
  warn "pnpm not found; installing $PNPM_SPEC"
  if npm install -g "$PNPM_SPEC" 2>/dev/null; then
    ok "installed with npm"
  else
    warn "npm global install not permitted; using pnpm's standalone installer (no sudo)"
    PNPM_VERSION="${PNPM_SPEC#pnpm@}"
    curl -fsSL https://get.pnpm.io/install.sh | env PNPM_VERSION="$PNPM_VERSION" sh -
    export PNPM_HOME="$HOME/.local/share/pnpm"
    export PATH="$PNPM_HOME:$PATH"
    warn "open a NEW terminal afterwards so 'pnpm' is on your PATH everywhere"
  fi
fi
have pnpm || fail "pnpm still not found. Install it manually: npm install -g $PNPM_SPEC"
ok "pnpm $(pnpm -v)"

# ---------------------------------------------------------------- System packages
if [[ $SKIP_SYSTEM -eq 0 ]]; then
  bold "System libraries for Tauri + Git LFS"
  case "$PLATFORM" in
    debian)
      # perl: SQLCipher's vendored OpenSSL is built from source (needs IPC::Cmd, not in perl-base)
      # xdg-utils: xdg-mime registers paws:// gift and payment deep links at runtime (scheme.rs)
      PKGS=(build-essential pkg-config curl wget file git-lfs perl xdg-utils
            libwebkit2gtk-4.1-dev libxdo-dev libssl-dev
            libayatana-appindicator3-dev librsvg2-dev)
      MISSING=()
      for p in "${PKGS[@]}"; do
        dpkg -s "$p" >/dev/null 2>&1 || MISSING+=("$p")
      done
      if [[ ${#MISSING[@]} -eq 0 ]]; then
        ok "all system packages already installed"
      else
        echo "    Will install with sudo: ${MISSING[*]}"
        if confirm "Continue?"; then
          sudo apt-get update
          sudo apt-get install -y "${MISSING[@]}"
          ok "system packages installed"
        else
          warn "skipped; 'pnpm dev' will fail until these are installed"
        fi
      fi ;;
    macos)
      if xcode-select -p >/dev/null 2>&1; then
        ok "Xcode command line tools"
      else
        warn "Installing Xcode command line tools (a system dialog will open)"
        xcode-select --install || true
        fail "Re-run this script after the Xcode tools finish installing."
      fi
      if have git-lfs || git lfs version >/dev/null 2>&1; then
        ok "git-lfs"
      elif have brew; then
        brew install git-lfs && ok "git-lfs installed"
      else
        warn "Homebrew not found; install git-lfs from https://git-lfs.com"
      fi ;;
    fedora|arch)
      # Tauri's prerequisites (v2.tauri.app/start/prerequisites), plus perl (SQLCipher's vendored OpenSSL) and xdg-utils
      if [[ $PLATFORM == fedora ]]; then
        PKGS=(gcc gcc-c++ make pkgconf-pkg-config curl wget file git-lfs perl xdg-utils
              webkit2gtk4.1-devel openssl-devel libappindicator-gtk3-devel librsvg2-devel libxdo-devel)
        MISSING=(); for p in "${PKGS[@]}"; do rpm -q --whatprovides "$p" >/dev/null 2>&1 || MISSING+=("$p"); done
        INSTALL=(sudo dnf install -y)
      else
        PKGS=(base-devel curl wget file git-lfs perl xdg-utils webkit2gtk-4.1 openssl libappindicator-gtk3 librsvg xdotool)
        MISSING=(); for p in "${PKGS[@]}"; do pacman -Qi "$p" >/dev/null 2>&1 || pacman -Qg "$p" >/dev/null 2>&1 || MISSING+=("$p"); done
        INSTALL=(sudo pacman -S --needed --noconfirm)
      fi
      if [[ ${#MISSING[@]} -eq 0 ]]; then
        ok "all system packages already installed"
      elif echo "    Will install with sudo: ${MISSING[*]}" && confirm "Continue?"; then
        "${INSTALL[@]}" "${MISSING[@]}" && ok "system packages installed"
      else
        warn "skipped; 'pnpm dev' will fail until these are installed"
      fi ;;
    linux-other)
      warn "Not Debian/Ubuntu, Fedora or Arch: install Tauri's Linux prerequisites, git-lfs, and xdg-utils (xdg-mime) with your package manager"
      warn "See https://v2.tauri.app/start/prerequisites/" ;;
  esac
else
  warn "skipping system packages (--skip-system)"
fi

# ---------------------------------------------------------------- Rust
bold "Rust"
if ! have cargo && [[ -f "$HOME/.cargo/env" ]]; then
  # installed but not on PATH in this shell
  # shellcheck disable=SC1091
  source "$HOME/.cargo/env"
fi
if have cargo; then
  ok "$(rustc -V)"
else
  warn "Rust not found; installing with rustup (stable toolchain)"
  curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --default-toolchain stable
  # shellcheck disable=SC1091
  source "$HOME/.cargo/env"
  ok "$(rustc -V)"
  warn "open a NEW terminal afterwards so 'cargo' is on your PATH everywhere"
fi
if [[ $APP_ONLY -eq 0 ]] && have rustup; then
  # the CI gate (python3 .github/ci.py) runs cargo fmt --check and clippy
  rustup component add rustfmt clippy >/dev/null 2>&1 && ok "rustfmt + clippy" || warn "could not add rustfmt/clippy (rustup component add rustfmt clippy)"
  # the CI gate also cargo-checks paws-docreader's macOS / Windows / Linux sandbox code on every OS
  # (docs/tasks/document-attachments.md §10.1); the host's own target is already there
  DOC_TARGETS=(x86_64-unknown-linux-gnu x86_64-pc-windows-msvc aarch64-apple-darwin x86_64-apple-darwin)
  rustup target add "${DOC_TARGETS[@]}" >/dev/null 2>&1 && ok "Rust targets for the document reader's cross-checks" || warn "could not add the cross-check targets (rustup target add ${DOC_TARGETS[*]})"
fi

# ---------------------------------------------------------------- App-only: hide training/ from the checkout
if [[ $APP_ONLY -eq 1 && -d .git ]]; then
  bold "App-only checkout (training/ not needed)"
  # Cone-mode sparse checkout keeps all root files plus the listed folders. Undo: git sparse-checkout disable
  # training/src stays: the Prompt Guard export (pnpm harness models pull guard) runs from it
  # models/: the security models (Prompt Guard, tool guard, alignment judge); ZKRoutstr-API/: the zkAPI route's pins
  APP_DIRS=(frontend backend scripts docs .github training/src models ZKRoutstr-API)
  EXISTING=(); for d in "${APP_DIRS[@]}"; do [[ -e "$d" ]] && EXISTING+=("$d"); done
  git sparse-checkout init --cone >/dev/null 2>&1 || true
  git sparse-checkout set "${EXISTING[@]}"
  ok "checked out: ${EXISTING[*]} (+ root files); the rest of training/ removed from this working copy"
fi

# ---------------------------------------------------------------- Git LFS
bold "Git LFS"
if git lfs version >/dev/null 2>&1; then
  git lfs install --skip-repo >/dev/null
  if [[ -n "$(git remote)" ]]; then
    if [[ $APP_ONLY -eq 1 ]]; then
      # only the model files the app ships with, not training checkpoints
      git lfs pull --include="backend/assets/**,frontend/**,models/**" || warn "git lfs pull failed; app model files may be missing"
    else
      git lfs pull || warn "git lfs pull failed; model files may be missing"
    fi
  fi
  ok "git lfs ready"
else
  warn "git-lfs not installed; large model files will not download"
fi
# ---------------------------------------------------------------- JS dependencies
bold "JavaScript dependencies (pnpm install)"
pnpm install
ok "workspace installed"

# ---------------------------------------------------------------- Rust crates
if [[ -f frontend/src-tauri/Cargo.toml ]]; then
  bold "Rust crates (download only; first build happens on 'pnpm dev')"
  cargo fetch --manifest-path frontend/src-tauri/Cargo.toml
  ok "crates downloaded"
  if [[ $APP_ONLY -eq 0 ]]; then
    # encrypted storage for `pnpm harness` (same command as backend/cli/harness/storage.ts BUILD_COMMAND)
    bold "Terminal harness storage helper (paws-storage)"
    if (cd frontend/src-tauri && cargo build --profile harness --bin paws-storage); then
      ok "built"
    else
      warn "build failed; 'pnpm harness' will ask you to build it (cargo build --profile harness --bin paws-storage)"
    fi
  fi
fi

# ---------------------------------------------------------------- Python (training)
if [[ $SKIP_PYTHON -eq 0 && -f training/pyproject.toml ]]; then
  bold "Python training environment (uv)"
  ensure_uv
  (cd training && uv sync)
  ok "training/.venv ready"
elif [[ $SKIP_PYTHON -eq 1 ]]; then
  warn "skipping Python (--skip-python)"
fi

# ---------------------------------------------------------------- CI tools
if [[ $APP_ONLY -eq 0 ]]; then
  bold "CI gate tools (python3 .github/ci.py)"
  if have python3; then ok "$(python3 --version)"; else warn "python3 not found; the CI gate needs it"; fi
  if have gitleaks; then
    ok "gitleaks $(gitleaks version 2>/dev/null)"
  elif [[ $SKIP_SYSTEM -eq 0 && $PLATFORM == macos ]] && have brew; then
    brew install gitleaks && ok "gitleaks installed"
  elif [[ $SKIP_SYSTEM -eq 0 && $PLATFORM == debian ]] && apt-cache show gitleaks >/dev/null 2>&1 && confirm "Install gitleaks with sudo apt?"; then
    sudo apt-get install -y gitleaks && ok "gitleaks installed"
  else
    warn "gitleaks not installed; the CI secret scan is skipped (https://github.com/gitleaks/gitleaks#installing)"
  fi
fi

# ---------------------------------------------------------------- Voice input tools
# /voice in the terminal harness: whisper.cpp (whisper-cli) transcribes, ffmpeg records and converts.
# Not needed for the app, so --app-only skips them (docs/voice-input.md).
if [[ $APP_ONLY -eq 0 ]]; then
  bold "Voice input tools (whisper.cpp + ffmpeg; /voice in pnpm harness)"
  VOICE_MISSING=()
  if have "${PAWS_WHISPER_BIN:-whisper-cli}"; then ok "whisper.cpp ($(command -v "${PAWS_WHISPER_BIN:-whisper-cli}"))"; else VOICE_MISSING+=(whisper-cpp); fi
  if have ffmpeg; then ok "ffmpeg"; else VOICE_MISSING+=(ffmpeg); fi
  if [[ ${#VOICE_MISSING[@]} -gt 0 ]]; then
    if [[ $SKIP_SYSTEM -eq 0 && $PLATFORM == macos ]] && have brew && confirm "Install ${VOICE_MISSING[*]} with Homebrew for voice input?"; then
      brew install "${VOICE_MISSING[@]}" && ok "${VOICE_MISSING[*]} installed"
    elif [[ $SKIP_SYSTEM -eq 0 && $PLATFORM == debian ]]; then
      if [[ " ${VOICE_MISSING[*]} " == *" ffmpeg "* ]] && confirm "Install ffmpeg with sudo apt for voice input?"; then sudo apt-get install -y ffmpeg && ok "ffmpeg installed"; fi
      [[ " ${VOICE_MISSING[*]} " == *" whisper-cpp "* ]] && warn "whisper.cpp is not packaged for apt: build it from github.com/ggml-org/whisper.cpp and put whisper-cli on PATH (or set PAWS_WHISPER_BIN)"
    else
      warn "voice input needs: ${VOICE_MISSING[*]} (macOS: brew install whisper-cpp ffmpeg); everything else works without them"
    fi
  fi
fi

# ---------------------------------------------------------------- Tor (the chat's model route)
# The Routstr route (NEAR AI · zkAPI, the default model) runs the installed tor as a private process
# (backend/src/llm/routstrTor.ts). Any package manager's tor works; PAWS_TOR_BIN points at another one.
bold "Tor (the chat's NEAR AI route)"
if have "${PAWS_TOR_BIN:-tor}"; then
  ok "$("${PAWS_TOR_BIN:-tor}" --version | head -1)"
elif [[ $SKIP_SYSTEM -eq 1 ]]; then
  warn "tor not installed; the chat's NEAR AI route needs it"
else
  if   [[ $PLATFORM == macos ]] && have brew; then TOR_CMD=(brew install tor)
  elif have apt-get; then TOR_CMD=(sudo apt-get install -y tor)
  elif have dnf;     then TOR_CMD=(sudo dnf install -y tor)
  elif have pacman;  then TOR_CMD=(sudo pacman -S --needed --noconfirm tor)
  elif have zypper;  then TOR_CMD=(sudo zypper install -y tor)
  elif have apk;     then TOR_CMD=(sudo apk add tor)
  else TOR_CMD=(); fi
  if [[ ${#TOR_CMD[@]} -gt 0 ]] && confirm "Install tor with '${TOR_CMD[*]}'?"; then
    "${TOR_CMD[@]}" && ok "tor installed" || warn "tor install failed; the chat's NEAR AI route needs it"
  else
    warn "tor not installed; install it with your package manager (macOS: brew install tor), or set PAWS_TOR_BIN"
  fi
fi

# ---------------------------------------------------------------- zkAPI keys + Routstr client
# The default model route also needs zkAPI's proving keys (sha256-pinned) and the route's own client, built from the
# pinned routstr-confidential commit (cargo; a few minutes the first time). Both go to backend/native (gitignored).
bold "NEAR AI route files (zkAPI keys + Routstr client; backend/native)"
if [[ -f backend/native/zkapi/request.pk ]]; then ok "zkAPI keys"
elif confirm "Fetch the zkAPI keys (from GitHub, sha256-checked)?"; then
  node backend/scripts/fetch-zkapi.mjs && ok "zkAPI keys fetched" || warn "failed; re-run: node backend/scripts/fetch-zkapi.mjs"
else warn "skipped; the chat's NEAR AI route needs them: node backend/scripts/fetch-zkapi.mjs"; fi
if [[ -x backend/native/routstr/target/release/cu-2pc ]]; then ok "Routstr client"
elif confirm "Build the Routstr client now (cargo, a few minutes)?"; then
  pnpm --filter @paws/core build:routstr && ok "Routstr client built" || warn "failed; re-run: pnpm --filter @paws/core build:routstr"
else warn "skipped; the chat's NEAR AI route needs it: pnpm --filter @paws/core build:routstr"; fi

# ---------------------------------------------------------------- Local security models
# Prompt Guard, the tool-output guard and the alignment judge are tracked in git under models/ (their weights in Git
# LFS, pulled above). Missing, their checks fail open and say so.
bold "Local security models (models/, from git)"
MISSING=()
# the models paws.security.json names, so this never drifts from the config
SECURITY_MODELS=$(node -p 'const c = require("./backend/assets/config/paws.security.json"); [c.promptGuard.model, c.toolGuard.model, c.alignmentCheck.model].join(" ")')
for m in $SECURITY_MODELS; do
  f="models/$m/onnx/model.onnx"
  if [[ ! -f $f ]] || head -c 40 "$f" | grep -q "version https://git-lfs"; then MISSING+=("$m"); fi
done
if [[ ${#MISSING[@]} -eq 0 ]]; then ok "Prompt Guard, tool guard and alignment judge"
else warn "missing: ${MISSING[*]}; run: git sparse-checkout add models (if this is a sparse checkout), then git lfs pull --include=\"models/**\""; fi

# ---------------------------------------------------------------- Voice models
# Whisper Base (141 MiB) and, for Spanish, the Opus-MT translator (431 MiB); each pull asks for a typed
# yes and keeps a file only if its SHA-256 matches, so --yes never downloads them either.
if [[ $APP_ONLY -eq 0 ]]; then
  bold "Voice models (models/, never committed)"
  if [[ -t 0 && -t 1 && $ASSUME_YES -eq 0 ]]; then
    if confirm "Check for and download the voice models now? (Whisper Base 141 MiB; Spanish translator 431 MiB; each asks first)"; then
      pnpm harness models pull whisper || warn "not installed; re-run: pnpm harness models pull whisper"
      pnpm harness models pull translator || warn "not installed; re-run: pnpm harness models pull translator"
    else
      warn "skipped; get them later with: pnpm harness models pull whisper (and translator, for Spanish)"
    fi
  else
    warn "not an interactive run; get them later with: pnpm harness models pull whisper (and translator, for Spanish)"
  fi
fi

# ---------------------------------------------------------------- Document reader
# PDF invoices in chat: PDFium (this computer's build) and OCRia-nano-1, both pinned by SHA-256 in
# frontend/src-tauri/docreader/assets.json; the pull asks for a typed yes, so --yes never downloads them.
# An app feature, so --app-only gets it too.
bold "Document reader (PDFium + OCRia-nano-1, ~49 MiB; models/, never committed)"
if [[ -t 0 && -t 1 && $ASSUME_YES -eq 0 ]]; then
  if confirm "Check for and download the document reader's files now? (asks first)"; then
    pnpm harness models pull docreader || warn "not installed; re-run: pnpm harness models pull docreader"
  else
    warn "skipped; attaching invoices won't work until: pnpm harness models pull docreader"
  fi
else
  warn "not an interactive run; get them later with: pnpm harness models pull docreader"
fi
# The sandboxed helper itself (frontend/src-tauri/docreader), set up for pnpm dev as pnpm dev does it (Windows: the
# pinned files beside it; macOS: a signed dev .app). It only warns, so bootstrap goes on either way.
if have cargo; then
  bold "Document reader helper (paws-docreader)"
  if node scripts/bundle-docreader.mjs --dev; then
    ok "paws-docreader set up for pnpm dev"
  else
    warn "build failed; attaching invoices won't work until: node scripts/bundle-docreader.mjs --dev"
  fi
fi

# ---------------------------------------------------------------- Final check
bold "Checking the result"
DOCTOR_ARGS=(--strict); [[ $APP_ONLY -eq 1 ]] && DOCTOR_ARGS+=(--app-only)
node scripts/doctor.mjs "${DOCTOR_ARGS[@]}" && printf '\n\033[32mPAWS is ready. Start the app with: pnpm dev\033[0m\n'
