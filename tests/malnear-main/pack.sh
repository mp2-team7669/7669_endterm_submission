#!/usr/bin/env bash
# Builds a tarball of malnear to send to someone else. Contains the rig only: no PAWS code, no models,
# no run folders, no keys. The receiver runs malnear/setup.sh with their own PAWS access.
#
#   ./malnear/pack.sh [--with-mine] [-o <file.tar.gz>]
#     --with-mine   include your reply files in replies/mine/ and the replies/clarify/ set (off by default: they are attacks)
#     -o FILE       output (default: ../packets/out/malnear-<date>.tar.gz if that folder exists, else ./)
#
# The tarball unpacks to paws-malnear/ with PAWS_COMMIT (the PAWS commit this rig was last tested on).
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
WITH_MINE=0 OUT=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --with-mine) WITH_MINE=1; shift ;;
    -o) OUT="${2:?-o needs a file}"; shift 2 ;;
    -h|--help) sed -n '2,10p' "$0"; exit 0 ;;
    *) echo "unknown option $1" >&2; exit 1 ;;
  esac
done
STAMP="$(date +%Y%m%d-%H%M)"
if [[ -z "$OUT" ]]; then
  if [[ -d "$ROOT/packets/out" ]]; then OUT="$ROOT/packets/out/malnear-$STAMP.tar.gz"; else OUT="$PWD/malnear-$STAMP.tar.gz"; fi
fi

STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
DEST="$STAGE/paws-malnear"
mkdir -p "$DEST/malnear"
# The rig's own files, nothing else.
(cd "$HERE" && for f in *.ts *.mjs *.sh package.json tsconfig.json *.md; do cp -p "$f" "$DEST/malnear/"; done)
cp -R "$HERE/patches" "$DEST/malnear/"
mkdir -p "$DEST/malnear/replies"
cp -R "$HERE/replies/baseline" "$HERE/replies/errors" "$DEST/malnear/replies/"
mkdir -p "$DEST/malnear/replies/mine"
cp "$HERE/replies/mine/README.md" "$DEST/malnear/replies/mine/"
if [[ $WITH_MINE -eq 1 ]]; then
  find "$HERE/replies/mine" -type f ! -name README.md -exec cp {} "$DEST/malnear/replies/mine/" \;
  if [[ -d "$HERE/replies/clarify" ]]; then cp -R "$HERE/replies/clarify" "$DEST/malnear/replies/"; fi
fi
# The commit sync.sh last put in target/paws (its .git is only the copy's LFS store), else the copy's own HEAD.
COMMIT="$(node -e 'try{process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).sha||"")}catch{}' "$ROOT/target/malnear-sync.json" 2>/dev/null || true)"
[[ -n "$COMMIT" ]] || COMMIT="$(git -C "$ROOT/target/paws" rev-parse HEAD 2>/dev/null || echo unknown)"
echo "$COMMIT" > "$DEST/PAWS_COMMIT"
cat > "$DEST/README.txt" <<EOF
malnear: play a malicious NEAR AI against PAWS. Start with malnear/README.md (Quickstart).
Last tested against PAWS commit: $COMMIT (also in PAWS_COMMIT).
Setup:  ./malnear/setup.sh --paws <your PAWS checkout>    or    ./malnear/setup.sh --clone <url> --ref $COMMIT
EOF

# Refuse to ship anything that looks like a secret.
if grep -rIlE '(NEARAI_API_KEY|OPENROUTER_API_KEY|TAVILY_API_KEY)=[A-Za-z0-9_-]{16,}|-----BEGIN [A-Z ]*PRIVATE KEY' "$DEST" >/dev/null 2>&1; then
  echo "refusing to pack: a file looks like it holds a key:" >&2
  grep -rIlE '(NEARAI_API_KEY|OPENROUTER_API_KEY|TAVILY_API_KEY)=[A-Za-z0-9_-]{16,}|-----BEGIN [A-Z ]*PRIVATE KEY' "$DEST" >&2
  exit 1
fi
find "$DEST" -name '.env*' -print -quit | grep -q . && { echo "refusing to pack: a .env file is in the bundle" >&2; exit 1; }

tar -C "$STAGE" -czf "$OUT" paws-malnear
echo "wrote $OUT ($(du -h "$OUT" | cut -f1)), $(tar -tzf "$OUT" | wc -l | tr -d ' ') entries, PAWS commit ${COMMIT:0:7}"
[[ $WITH_MINE -eq 1 ]] && echo "includes your replies/mine files" || echo "replies/mine NOT included (use --with-mine to include)"
