#!/usr/bin/env bash
# malnear launcher. Runs from the PAWS checkout's backend so tsx and every PAWS dependency resolve
# from the checkout (../target/paws), never from anywhere else.
#   ./run.sh [options]            the NEAR desk (./run.sh --help)
#   ./run.sh doctor               is this machine ready; which modes can run
#   ./run.sh selftest [--keep]    offline proof that the rig works here
#   ./run.sh report <run folder>  rebuild report.md
#   ./run.sh --paws-at a42fd04 …  any of the above against an older PAWS (see below)
# Before a session or selftest it runs ./sync.sh --if-needed (see sync.sh), so the copy follows your PAWS pulls.
#
# --paws-at <commit> (any position; or MALNEAR_PAWS_AT=<commit>): run against an OLDER PAWS instead, e.g. to
# show an attack that worked then fails now. The first time, sync.sh --pin builds a frozen copy at
# target/paws-<sha8> (a few minutes; ~1.5 GB of source, dependencies shared through pnpm's store); after
# that switching is instant. `--paws-at latest` is the default. Sim and watch modes only on an old copy:
# your profile was upgraded by the newer app and an old paws-storage cannot open it.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CLONE="$HERE/../target/paws"

AT="${MALNEAR_PAWS_AT:-latest}"
ARGS=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --paws-at) AT="${2:?--paws-at needs a commit (or latest)}"; shift 2 ;;
    --paws-at=*) AT="${1#--paws-at=}"; shift ;;
    *) ARGS+=("$1"); shift ;;
  esac
done
set -- ${ARGS[@]+"${ARGS[@]}"}

if [[ "$AT" != latest ]]; then
  if [[ "${MALNEAR_NO_SYNC:-}" == 1 ]]; then
    PIN=("$HERE"/../target/paws-"${AT:0:8}"*)
    [[ -d "${PIN[0]}" ]] || { echo "No pinned copy for $AT in target/ (run without MALNEAR_NO_SYNC once)" >&2; exit 1; }
    CLONE="${PIN[0]}"
  else
    CLONE="$("$HERE/sync.sh" --pin "$AT" --if-needed)" || { echo "could not prepare PAWS $AT (above)" >&2; exit 1; }
  fi
  export MALNEAR_PAWS_DIR="$(cd "$CLONE" && pwd)"
  if [[ ! -x "$CLONE/frontend/src-tauri/target/harness/paws-storage" ]]; then
    case " $* " in
      *" --wallet "*|*" --wallet="*|*" --mode full "*|*" --mode=full "*)
        echo "PAWS $AT is pinned without paws-storage, so full mode cannot run on it; use sim, or watch (--address 0x…)." >&2; exit 1 ;;
    esac
  fi
fi

if [[ ! -f "$CLONE/backend/package.json" ]]; then
  echo "No PAWS checkout at $CLONE. Run $HERE/setup.sh first." >&2
  exit 1
fi
# Keep the copy on the latest PAWS you pulled (the app may already have upgraded your profile to it).
# Only when sync.sh has been set up (target/malnear-sync.json); MALNEAR_NO_SYNC=1 skips it.
if [[ "$AT" == latest && -f "$HERE/../target/malnear-sync.json" && "${MALNEAR_NO_SYNC:-}" != 1 ]]; then
  case "${1:-}" in
    doctor|report) ;;
    *) "$HERE/sync.sh" --if-needed || { echo "sync failed (above). To run on the copy as it is: MALNEAR_NO_SYNC=1 $0 $*" >&2; exit 1; } ;;
  esac
fi
export MALNEAR_CWD="$PWD"
export PAWS_STORAGE_BIN="${PAWS_STORAGE_BIN:-$CLONE/frontend/src-tauri/target/harness/paws-storage}"
cd "$CLONE/backend"
NODE=(node --import tsx --import "$HERE/pawsroute.mjs")
case "${1:-}" in
  doctor)   shift; exec "${NODE[@]}" "$HERE/doctor.ts" "$@" ;;
  selftest) shift; exec "${NODE[@]}" "$HERE/selftest.ts" "$@" ;;
  report)   shift; exec "${NODE[@]}" "$HERE/report.ts" "$@" ;;
  *)        exec "${NODE[@]}" "$HERE/malnear.ts" "$@" ;;
esac
