#!/usr/bin/env bash
# @pipeline zkapi-payment
# Regenerates our patches/<repo>.patch from the working trees, against a base tree of the pinned upstreams.
#   patches/make-patches.sh <base root>
# where <base root>/{zkapi,routstr-core} are the pinned commits with only the patches below ours applied: nothing for
# zkapi, the teammate's patches/routstr-core.e2ee.patch for routstr-core (for example: copy Server/ elsewhere and run
# FETCH_BASE_ONLY=1 fetch.sh there). The E2EE patches and protocol/driver.patch are not regenerated here: they are
# the teammate's and the protocol's. Only the files listed below are compared, so a change outside them shows up here
# first, as a new line, and in README.md's "changes" tables.
set -euo pipefail
cd "$(dirname "$0")/.."
pristine="${1:?usage: patches/make-patches.sh <base root>}"

diff_file() { # repo, path: one file's unified diff in git's a/ b/ form (a new file against /dev/null)
  local old="$pristine/$1/$2" new="$1/$2"
  if [ -f "$old" ]; then
    diff -u --label "a/$2" --label "b/$2" "$old" "$new" || true
  else
    diff -u --label /dev/null --label "b/$2" /dev/null "$new" || true
  fi
}
patch_for() { # repo, paths...
  local repo=$1; shift
  for path in "$@"; do diff_file "$repo" "$path"; done > "patches/$repo.patch"
  echo "patches/$repo.patch: $(grep -c '^+++ ' "patches/$repo.patch") files"
}

patch_for zkapi \
  protocol/rust/crates/zkapi-types/src/wire.rs \
  crates/zkapi-serverd/src/config.rs \
  crates/zkapi-serverd/src/processor_v2.rs \
  crates/zkapi-serverd/src/processor_routstr.rs \
  crates/zkapi-serverd/src/processor_routstr_tests.rs \
  crates/zkapi-serverd/src/routes.rs \
  crates/zkapi-cli/src/main.rs
patch_for routstr-core \
  routstr/confidential.py \
  routstr/confidential_ws.py \
  routstr/payment/price.py \
  routstr/zkapi_payment.py \
  tests/unit/test_confidential_e2ee.py \
  tests/unit/test_zkapi_payment.py
