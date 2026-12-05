#!/usr/bin/env bash
# Bring the rig's private PAWS copy (target/paws) up to the latest PAWS commit you pulled, so the rig runs
# the same code as your app and can open the same profile (the app upgrades the profile's schema when a
# new version opens it; an older paws-storage then refuses it).
#
#   ./malnear/sync.sh --paws ~/path/to/PAWS   first time: remember where PAWS is, then sync
#   ./malnear/sync.sh                         sync to the latest commit there (its branch's upstream, e.g. origin/main)
#   ./malnear/sync.sh --if-needed             only when PAWS has moved on (run.sh does this before every session)
#   ./malnear/sync.sh --ref <commit>          a specific commit instead of the latest
#   ./malnear/sync.sh --pin <commit>          a SECOND, frozen copy at target/paws-<sha8> for an older PAWS,
#                                             next to the latest one (run.sh --paws-at <commit> uses it).
#                                             No paws-storage build unless --storage: your profile has
#                                             likely been upgraded past what an old PAWS can open.
#
# Your PAWS checkout is only READ: the commit is exported with `git archive` with lazy fetching off and
# git-lfs not loaded, so nothing is downloaded or written there. LFS files (the models) are copied from
# local copies whose SHA-256 matches; one that exists nowhere locally is downloaded into the rig copy's own
# LFS store. Then: pnpm install and the paws-storage build in target/paws, and target/malnear-sync.json.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
TARGET="$ROOT/target/paws"
STAMP="$ROOT/target/malnear-sync.json"
SRC="" REF="" IF_NEEDED=0 PIN=0 WANT_STORAGE=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --paws) SRC="${2:?--paws needs a path}"; shift 2 ;;
    --ref) REF="${2:?--ref needs a commit}"; shift 2 ;;
    --pin) REF="${2:?--pin needs a commit}"; PIN=1; shift 2 ;;
    --storage) WANT_STORAGE=1; shift ;;
    --if-needed) IF_NEEDED=1; shift ;;
    -h|--help) sed -n '2,19p' "$0"; exit 0 ;;
    *) echo "unknown option $1 (see --help)" >&2; exit 1 ;;
  esac
done

exec 3>&1 1>&2
STORAGE_BUILD=1
[[ $PIN -eq 1 && $WANT_STORAGE -eq 0 ]] && STORAGE_BUILD=0

stamp_get() { [[ -f "$STAMP" ]] && node -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(s[process.argv[2]]??""))' "$STAMP" "$1" || true; }

[[ -n "$SRC" ]] || SRC="$(stamp_get source)"
[[ -n "$SRC" ]] || SRC="${MALNEAR_PAWS:-}"
if [[ -z "$SRC" ]]; then
  echo "Tell sync where your PAWS checkout is once: $HERE/sync.sh --paws <path>" >&2
  exit 1
fi
SRC="$(cd "$SRC" && pwd -P)"
[[ -f "$SRC/backend/package.json" ]] || { echo "$SRC does not look like a PAWS checkout (no backend/package.json)" >&2; exit 1; }

# Read-only git on the PAWS checkout: no global/system config (so the git-lfs filter is never loaded),
# no lazy fetch from its promisor remote, no prompts.
pgit() { GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_NO_LAZY_FETCH=1 GIT_LFS_SKIP_SMUDGE=1 GIT_TERMINAL_PROMPT=0 git -C "$SRC" "$@"; }

if [[ -z "$REF" ]]; then
  REF="$(pgit rev-parse --abbrev-ref --symbolic-full-name '@{upstream}' 2>/dev/null || echo HEAD)"
fi
SHA="$(pgit rev-parse --verify "$REF^{commit}")" || { echo "PAWS at $SRC has no commit $REF" >&2; exit 1; }
if [[ $PIN -eq 1 ]]; then
  # A pinned copy lives next to the latest one and never moves: its own folder and stamp.
  TARGET="$ROOT/target/paws-${SHA:0:8}"
  STAMP="$ROOT/target/malnear-sync-${SHA:0:8}.json"
fi
SUBJECT="$(pgit log -1 --format=%s "$SHA")"
DATE="$(pgit log -1 --format=%cs "$SHA")"
BIN="$TARGET/frontend/src-tauri/target/harness/paws-storage"

# The patches are part of what the copy is: a changed patch (a malnear update) means a new sync.
PATCHES="$(cat "$HERE"/patches/* 2>/dev/null | sha256sum | cut -c1-16)"
if [[ $IF_NEEDED -eq 1 && "$(stamp_get sha)" == "$SHA" && "$(stamp_get patches)" == "$PATCHES" && "$(stamp_get complete)" == "true" ]]; then
  [[ $PIN -eq 1 ]] && echo "$TARGET" >&3
  exit 0
fi
echo "malnear sync: PAWS $REF = ${SHA:0:8} ($DATE) $SUBJECT"
echo "  from $SRC (read only) into $TARGET"

STAGE="$(mktemp -d "$ROOT/target/.sync.XXXXXX")"
trap 'rm -rf "$STAGE"' EXIT
if ! pgit archive --format=tar "$SHA" | tar -x -C "$STAGE"; then
  echo "PAWS's git does not hold every file of ${SHA:0:8} locally (it is a partial clone)." >&2
  echo "Pull or check it out once in PAWS yourself; sync never downloads into your PAWS checkout." >&2
  exit 1
fi

# ---- LFS files: real content from local copies, else the rig copy's own LFS store -------------------
mkdir -p "$TARGET"
[[ -d "$TARGET/.git" ]] || git -C "$TARGET" init -q
LFS_URL="$(pgit remote get-url origin 2>/dev/null || true)"
LFS_URL="${LFS_URL%.git}.git/info/lfs"
sha_ok() { [[ -f "$1" ]] && [[ "$(sha256sum "$1" | cut -d' ' -f1)" == "$2" ]]; }
missing=0
while IFS= read -r -d '' f; do
  [[ "$(head -c 40 "$f" | tr -d '\000')" == "version https://git-lfs"* ]] || continue
  rel="${f#$STAGE/}"
  oid="$(sed -n 's/^oid sha256:\([0-9a-f]\{64\}\)$/\1/p' "$f")"
  [[ -n "$oid" ]] || continue
  store="${oid:0:2}/${oid:2:2}/$oid"
  found=""
  for cand in "$TARGET/.git/lfs/objects/$store" "$SRC/.git/lfs/objects/$store" "$SRC/$rel" "$TARGET/$rel"; do
    if sha_ok "$cand" "$oid"; then found="$cand"; break; fi
  done
  if [[ -n "$found" ]]; then
    cp "$found" "$f.real" && mv "$f.real" "$f"
    echo "  lfs  $rel (local copy)"
  else
    echo "  lfs  $rel: no local copy, downloading into the rig's own LFS store…"
    if (cd "$TARGET" && git -c "lfs.url=$LFS_URL" lfs smudge -- "$rel" <"$f" >"$f.real") && sha_ok "$f.real" "$oid"; then
      mkdir -p "$TARGET/.git/lfs/objects/${oid:0:2}/${oid:2:2}"
      cp "$f.real" "$TARGET/.git/lfs/objects/$store"
      mv "$f.real" "$f"
    else
      rm -f "$f.real"
      echo "  !! could not get $rel (sign in with access to the PAWS repo, then sync again)" >&2
      missing=$((missing + 1))
    fi
  fi
done < <(find "$STAGE" -type f -size -300c -print0)
if [[ $missing -gt 0 ]]; then
  echo "$missing LFS file(s) missing: target/paws was NOT changed." >&2
  exit 1
fi

# ---- replace the copy's source; keep its dependencies, Rust build, git store and .env.local --------
rsync -a --delete \
  --exclude=/.git --exclude=node_modules --exclude=/frontend/src-tauri/target --exclude=/.env.local \
  "$STAGE/" "$TARGET/"
if [[ ! -e "$TARGET/.env.local" && -e "$SRC/.env.local" ]]; then
  ln -s "$SRC/.env.local" "$TARGET/.env.local"
fi
# Security models the commit does not carry in git (older PAWS pulled them with `pnpm harness models pull`):
# link the folders your PAWS checkout already has, read only, as the rig always did.
if [[ -d "$SRC/models" ]]; then
  mkdir -p "$TARGET/models"
  for d in "$SRC"/models/*/; do
    d="${d%/}"; n="$(basename "$d")"
    [[ -e "$TARGET/models/$n" ]] || { ln -s "$d" "$TARGET/models/$n"; echo "  model $n (linked from $SRC/models, read only)"; }
  done
fi

# malnear's own patches to the copy (patches/): the app layers in the paws-storage helper.
APP_LAYERS=false
if [[ $STORAGE_BUILD -eq 0 ]]; then
  :  # no paws-storage in this copy, so nothing for the patch to add to
elif node "$HERE/patches/apply.mjs" "$TARGET"; then
  APP_LAYERS=true
else
  echo "  !! app layers not patched in (see above): full mode runs without your contacts and safety settings" >&2
fi

echo "  installing dependencies (pnpm)…"
(cd "$TARGET" && pnpm install --frozen-lockfile --reporter=silent)

STORAGE="not built (cargo not found: full mode unavailable)"
[[ $STORAGE_BUILD -eq 0 ]] && STORAGE="not built (pinned copy: sim and watch modes; ./sync.sh --pin $REF --storage to build it)"
if [[ $STORAGE_BUILD -eq 1 ]] && command -v cargo >/dev/null 2>&1; then
  echo "  building paws-storage (full mode)…"
  LOG="$ROOT/target/$(basename "$TARGET")-storage-build.log"
  if ! (cd "$TARGET/frontend/src-tauri" && cargo build --profile harness --bin paws-storage) >"$LOG" 2>&1; then
    tail -30 "$LOG" >&2
    echo "paws-storage build failed (full log: $LOG)" >&2
    exit 1
  fi
  STORAGE="built"
fi
SCHEMA="$(sed -n 's/^pub(crate) const SCHEMA_VERSION: i64 = \([0-9]*\);.*/\1/p' "$TARGET/frontend/src-tauri/src/storage.rs" | head -1)"

PINNED="$PIN" SOURCE="$SRC" REFN="$REF" SHA="$SHA" SUBJECT="$SUBJECT" DATE="$DATE" SCHEMA="$SCHEMA" STORAGE="$STORAGE" APP_LAYERS="$APP_LAYERS" PATCHES="$PATCHES" node -e '
  const e = process.env;
  require("fs").writeFileSync(process.argv[1], JSON.stringify({
    source: e.SOURCE, pinned: e.PINNED === "1", ref: e.REFN, sha: e.SHA, subject: e.SUBJECT, date: e.DATE,
    schema: e.SCHEMA ? Number(e.SCHEMA) : null, storage: e.STORAGE, appLayers: e.APP_LAYERS === "true", patches: e.PATCHES,
    complete: true, syncedAt: new Date().toISOString(),
  }, null, 2) + "\n");' "$STAMP"
echo "malnear sync: done. PAWS ${SHA:0:8} · profile schema ${SCHEMA:-?} · paws-storage $STORAGE · app layers $APP_LAYERS"
[[ $PIN -eq 1 ]] && echo "$TARGET" >&3
exit 0
