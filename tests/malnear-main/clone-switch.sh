#!/usr/bin/env bash
# Switch the audit clone between the vulnerable old commit and the compiling #98 pin.
#   ./clone-switch.sh old      -> a71ae46 (PR #87): clarify-label-spoof is LIVE
#   ./clone-switch.sh main     -> bf674be5 (PR #98): the compiling pin (NOT origin/main, which is #156 and does not compile)
#   ./clone-switch.sh status   -> print the current commit
# Both commits already live in the clone's object store, so this never needs the network.
# Untracked setup (models symlinks, .env.local, node_modules, paws-storage) is never touched.
set -euo pipefail

CLONE="$HOME/eth/paws-audit/target/paws"
OLD="a71ae46"    # PR #87  — clarify branch has no PLAN_WRITE_INTENTS filter; spoof works
MAIN="bf674be5"  # PR #98  — spoof fixed; last commit that compiles (origin/main #156 does not)

cd "$CLONE"
case "${1:-status}" in
  old)    TARGET="$OLD" ;;
  main)   TARGET="$MAIN" ;;
  status) git log --oneline -1; exit 0 ;;
  *)      echo "usage: clone-switch.sh old|main|status"; exit 1 ;;
esac

if ! git rev-parse --verify --quiet "${TARGET}^{commit}" >/dev/null; then
  echo "commit $TARGET not in the clone; fetching live main from ~/eth/PAWS ..."
  git fetch --no-tags "$HOME/eth/PAWS" main
  cp -rn "$HOME/eth/PAWS/.git/lfs/objects/"* .git/lfs/objects/ 2>/dev/null || true
fi

GIT_LFS_SKIP_SMUDGE=1 git reset --hard "$TARGET"
git lfs checkout
echo "now on: $(git log --oneline -1)"
