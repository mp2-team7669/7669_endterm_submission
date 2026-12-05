#!/usr/bin/env bash
# One-time setup of malnear on a new machine (Linux or macOS; on Windows use WSL).
#
#   ./malnear/setup.sh --paws /path/to/existing/PAWS/checkout   [--full] [--models]
#   ./malnear/setup.sh --clone <git url or path> [--ref <commit>] [--full] [--models]
#
#   --paws   use a PAWS checkout you already have (linked, not copied; nothing in it is changed
#            except installing its node_modules if they are missing)
#   --clone  make a private clone next to malnear (target/paws); --ref pins the commit (see PAWS_COMMIT)
#   --full   also build paws-storage (Rust, ~2.3 GB, a few minutes): only needed for full mode
#   --models pull the DeBERTa guard + judge (~0.6 GB) with the GitHub CLI (needs `gh auth login` with
#            access to the PAWS repo; each download asks for a typed yes)
#
# Ends with ./run.sh doctor and ./run.sh selftest. Safe to run again.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
TARGET="$ROOT/target/paws"
PAWS="" CLONE="" REF="" FULL=0 MODELS=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --paws) PAWS="${2:?--paws needs a path}"; shift 2 ;;
    --clone) CLONE="${2:?--clone needs a git url or path}"; shift 2 ;;
    --ref) REF="${2:?--ref needs a commit}"; shift 2 ;;
    --full) FULL=1; shift ;;
    --models) MODELS=1; shift ;;
    -h|--help) sed -n '2,17p' "$0"; exit 0 ;;
    *) echo "unknown option $1 (see --help)" >&2; exit 1 ;;
  esac
done

need() { command -v "$1" >/dev/null 2>&1 || { echo "missing: $1 ($2)" >&2; exit 1; }; }
need node "Node.js; PAWS's .nvmrc says which version"
need pnpm "npm i -g pnpm, or corepack enable"
need git "git"

mkdir -p "$ROOT/target" "$ROOT/runs"
if [[ -e "$TARGET" ]]; then
  echo "PAWS checkout already at $TARGET (leaving it as it is)"
elif [[ -n "$PAWS" ]]; then
  [[ -f "$PAWS/backend/package.json" ]] || { echo "$PAWS does not look like a PAWS checkout (no backend/package.json)" >&2; exit 1; }
  ln -s "$(cd "$PAWS" && pwd -P)" "$TARGET"
  echo "linked $TARGET -> $(cd "$PAWS" && pwd -P)"
elif [[ -n "$CLONE" ]]; then
  need git-lfs "Git LFS: the intent and tagger models are stored with it"
  git lfs install --skip-repo >/dev/null
  git clone "$CLONE" "$TARGET"
  if [[ -n "$REF" ]]; then git -C "$TARGET" checkout -q "$REF"; fi
  git -C "$TARGET" lfs pull
  # The clone never pushes anywhere: drop its remote.
  git -C "$TARGET" remote remove origin 2>/dev/null || true
  echo "cloned PAWS $(git -C "$TARGET" log -1 --format='%h %s') into $TARGET (remote removed)"
else
  echo "Tell setup where PAWS is: --paws <existing checkout> or --clone <git url or path> (see --help)" >&2
  exit 1
fi

if [[ ! -d "$TARGET/node_modules/.pnpm" ]]; then
  echo "installing PAWS dependencies (pnpm, ~1.9 GB)…"
  (cd "$TARGET" && pnpm install --frozen-lockfile)
fi

if [[ $FULL -eq 1 ]]; then
  need cargo "Rust (rustup.rs), only for full mode"
  echo "building paws-storage (full mode)…"
  (cd "$TARGET/frontend/src-tauri" && cargo build --profile harness --bin paws-storage)
fi

if [[ $MODELS -eq 1 ]]; then
  need gh "GitHub CLI: Arch: sudo pacman -S github-cli; macOS: brew install gh; others: cli.github.com"
  gh auth status >/dev/null 2>&1 || { echo "run 'gh auth login' first (an account with access to the PAWS repo)" >&2; exit 1; }
  (cd "$TARGET/backend" && pnpm harness models pull guard && pnpm harness models pull judge)
fi

echo
"$HERE/run.sh" doctor || true
echo
"$HERE/run.sh" selftest
echo
echo "Ready. First session (no network, no wallet):  $HERE/run.sh --run first --operator <your name>"
echo "Read $HERE/README.md (Quickstart) before you start."
