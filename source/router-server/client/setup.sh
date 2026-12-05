#!/usr/bin/env bash
# @pipeline routstr-node
# Toy client, on this computer (not in the container): fetches routstr-confidential at the commit the Dockerfile pins,
# builds the client's prover (cu-prover) and 2PC peer (cu-2pc), and installs the reference driver's dependencies.
# Everything lands in router-server/.upstream/ (gitignored). Needs git, cargo (rustup picks the pinned 1.97.1), node.
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
commit="$(sed -n 's/^ARG RC_COMMIT=//p' "$here/Dockerfile")"
src="$here/.upstream/routstr-confidential"

mkdir -p "$src"
[ -d "$src/.git" ] || git -C "$src" init -q
git -C "$src" fetch -q --depth 1 https://github.com/jooray/routstr-confidential.git "$commit"
git -C "$src" checkout -q FETCH_HEAD
[ "$(git -C "$src" rev-parse HEAD)" = "$commit" ] || { echo "checkout is not $commit" >&2; exit 1; }

(cd "$src/crypto" && CARGO_TARGET_DIR="$here/.upstream/target" cargo build --release --locked -p zkbench -p twopc)
# --ignore-scripts: no dependency runs code at install time.
(cd "$src/crypto/client" && npm ci --ignore-scripts --no-audit --no-fund)
echo "client ready at $commit"
