#!/usr/bin/env bash
# @pipeline zkapi-payment
# Downloads the three upstreams at their pinned commits into Server/ (gitignored) and applies the patches:
# routstr-core and routstr-confidential get the teammate's E2EE patches (patches/<dir>.e2ee.patch, verbatim from
# routstr-e2ee-server) under ours; routstr-confidential also gets the client's driver patch (../protocol/driver.patch).
# FETCH_BASE_ONLY=1 skips our own patches/<dir>.patch (make-patches.sh diffs against such a tree).
# GitHub's archive of an exact commit SHA, not a clone: the sandbox this was built in can't write nested .git
# directories. Each archive's sha256 is pinned too: a mismatch stops the script (GitHub can, rarely, regenerate an
# archive; then compare the new tree with a clone at the same commit before updating the pin).
# Re-running replaces each directory, so a patch never applies twice.
set -euo pipefail
cd "$(dirname "$0")"

fetch() { # dir repo commit archive-sha256
  local dir=$1 repo=$2 commit=$3 want=$4 tmp
  tmp=".fetch-$dir" && rm -rf "$tmp" && mkdir "$tmp"
  curl -fsSL "https://codeload.github.com/$repo/tar.gz/$commit" -o "$tmp/src.tgz"
  local sum
  sum=$(shasum -a 256 "$tmp/src.tgz" | cut -d' ' -f1)
  if [ "$sum" != "$want" ]; then
    echo "$dir: archive sha256 $sum, expected $want" >&2
    exit 1
  fi
  rm -rf "$dir" || { echo "could not remove $dir; delete it and re-run" >&2; exit 1; }
  mkdir "$dir"
  # .env* files are left out: upstream ships only examples, and this sandbox refuses the name.
  tar -xzf "$tmp/src.tgz" -C "$dir" --strip-components 1 --exclude '.env*'
  echo "$commit" > "$dir/.pinned-commit"
  rm -rf "$tmp"
  # In order: the teammate's E2EE patch (verbatim), ours, and for routstr-confidential the client's driver patch
  # (../protocol/driver.patch, protocol v1). GIT_CEILING_DIRECTORIES keeps git apply from finding the PAWS repo
  # around this folder: inside a repo it silently skips paths that are not the repo's.
  local applied=""
  local ours="patches/$dir.patch"
  [ -z "${FETCH_BASE_ONLY:-}" ] || ours=""
  for p in "patches/$dir.e2ee.patch" $ours ${PATCHES_EXTRA:+"$PATCHES_EXTRA"}; do
    [ -f "$p" ] || continue
    (cd "$dir" && GIT_CEILING_DIRECTORIES="$PWD/.." git apply --whitespace=nowarn "../$p")
    applied="$applied + $p"
  done
  echo "$dir  $commit  archive sha256 $sum$applied"
}

# ethereum/zkapi main: circuit zkapi-v2-concession-v2, vault revision 4 (not release/v2-note-bound).
fetch zkapi ethereum/zkapi 6fb229af085f3156b5f25466c20de605cdcac476 \
  38de4af0072025d46153af9b904ddbff586eb77ceced3539db303f4c34235b81
# The dummy node and its sidecar/client, at the commits router-server/Dockerfile pins.
fetch routstr-core jooray/routstr-core aa66d1a8458113b5004d9f9783d1db5508d31d2b \
  88361cba14088a21ddfedd01c1b59d23b24cb11ccc4730ce4788a75b488fa5ad
PATCHES_EXTRA=../protocol/driver.patch \
  fetch routstr-confidential jooray/routstr-confidential 5e89c2ede8b117558501965bfde47565b752c2f1 \
  9a8292261c396d81bd6c78b2ae0d2babb2a2f0effd873368f52c7ed144e839e9
