#!/usr/bin/env bash
# Build the shipped Linux test build of PAWS: the .deb, the .tar.gz (Arch, Fedora, openSUSE) and the zip to send.
# The shared stage and check of `pnpm bundle` (scripts/bundle-docreader.mjs), a test build (PAWS_SHIP=1, feature
# ship-devtools: dev tools kept, no PR badge) held to one job and a memory cap so it finishes on a laptop with ~8 GB of
# RAM, then the Linux packages (package.mjs). Close heavy apps (VS Code, browsers) before running it.
#
# One-time setup on the build machine (docs/shipping-linux.md):
#   sudo apt install libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev patchelf build-essential curl
#   pnpm bootstrap:app && pnpm doctor
#   pnpm harness models pull docreader && pnpm harness models pull guard && pnpm harness models pull judge
#   pnpm --filter @paws/core build:routstr        # needs PAWS_ROUTSTR_URL / _PUBKEY in .env.local
#
# Usage, from anywhere:  build-scripts/linux/ship.sh
#   PAWS_BUILD_MEM=4500M build-scripts/linux/ship.sh     # another memory cap (default 6G)
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$root"
mem="${PAWS_BUILD_MEM:-6G}"

# Run a command under a memory cap with no swap, when systemd is there; plainly otherwise.
capped() {
  if command -v systemd-run >/dev/null && systemctl --user is-system-running >/dev/null 2>&1; then
    systemd-run --user --scope -q -p MemoryMax="$mem" -p MemorySwapMax=0 "$@"
  else
    "$@"
  fi
}

echo "==> 1/4 stage the document reader, reminders daemon, Node bridge and paws-node"
capped node scripts/bundle-docreader.mjs --stage

echo "==> 2/4 tauri build (.deb): shipped test build, dev tools kept, no PR badge"
# PAWS_SHIP + ship-devtools make the test build; the cargo settings trade speed for memory.
export PAWS_SHIP=1 CARGO_BUILD_JOBS=1 CARGO_PROFILE_RELEASE_LTO=false CARGO_PROFILE_RELEASE_CODEGEN_UNITS=256
capped pnpm --filter frontend tauri build --config src-tauri/tauri.bundle.conf.json --bundles deb \
  --features ship-devtools -- -j 1 --config profile.release.package.frontend.opt-level=0

echo "==> 3/4 check the bundle (pinned reader files, sandboxed reader, packaged bridge answers status)"
node scripts/bundle-docreader.mjs --check

echo "==> 4/4 the zip to send and the .tar.gz"
node "$root/build-scripts/linux/package.mjs"

out="frontend/src-tauri/target/release/bundle"
echo
echo "Done:"
ls -1 "$out"/deb/*.deb "$out"/*_linux_x86_64.* 2>/dev/null
echo
echo "Install here:  sudo apt remove paws; sudo apt install ./$(ls "$out"/deb/*.deb | head -1)"
