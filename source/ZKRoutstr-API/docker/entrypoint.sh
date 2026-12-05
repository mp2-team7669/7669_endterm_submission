#!/usr/bin/env bash
# @pipeline zkapi-payment
# The container's entrypoint (root). Three commands:
#   seed   copies the staging folder docker/seed-state.sh wrote (mounted at /seed) into the empty /data volume, once
#   run    (the default) checks the state and the secret file, then starts sidecar.sh as user near and Server/run.sh as
#          user zk; when either exits, it stops the other and exits non-zero (the restart policy restarts the stack)
#   check  (docker exec, while running) lists, for each secret, the processes whose environment holds it
# Secrets: /run/secrets/zkroutstr.env is a read-only file mount (never --env-file). The NEAR key goes to near's
# process only; the rest to a 0400 file on the /run/zk tmpfs that only zk reads, which run.sh hands out per process.
set -euo pipefail

SECRETS=/run/secrets/zkroutstr.env
RUN_DIR=/run/zk
PINS=/srv/protocol/pins.json
# The state run.sh needs; without any of them a server would start fresh on the live vault (docker/README.md).
REQUIRED="server.db node.db routstr_secret.key indexer.json challenger.json sidecar.token deploy/trusted-deployment.json"
CLEAN_PATH=/usr/local/bin:/usr/bin:/bin

die() { echo "entrypoint: $*" >&2; exit 1; }
[ "$(id -u)" = 0 ] || die "start as root (the image's default user); it drops to zk and near itself"

permissions() {
  mkdir -p /data/logs/routstr /data/near
  chown -R zk:zk /data
  chown -R near:near /data/near
  chown zk:near /data/sidecar.token
  chmod 0711 /data
  chmod 0700 /data/near
  chmod 0640 /data/sidecar.token
}

seed() {
  [ -d /seed ] || die "mount the staging folder: -v \"\$PWD/docker/seed:/seed:ro\""
  [ -z "$(ls -A /data)" ] || die "/data is not empty: refusing to overwrite a state"
  for f in $REQUIRED; do
    [ -s "/seed/$f" ] || die "/seed/$f is missing"
  done
  mkdir -p /data/deploy
  for f in $REQUIRED; do cp "/seed/$f" "/data/$f"; done
  [ -f /seed/deploy/deployment.json ] && cp /seed/deploy/deployment.json /data/deploy/
  permissions
  echo "seeded /data from /seed:"
  ls -la /data /data/deploy
}

run() {
  grep -q " $RUN_DIR tmpfs " /proc/mounts || die "mount a tmpfs at $RUN_DIR: --tmpfs $RUN_DIR:mode=0700"
  [ -r "$SECRETS" ] || die "mount docker/.env read-only at $SECRETS"
  ! grep -q '^DEPLOYER_PRIVATE_KEY=' "$SECRETS" || die "docker/.env holds DEPLOYER_PRIVATE_KEY: remove it (the deploy is done)"
  for f in $REQUIRED; do
    [ -s "/data/$f" ] || die "/data/$f is missing: seed the volume first (docker/README.md); never start on an empty state"
  done
  python3 - "$PINS" /data/deploy/trusted-deployment.json <<'EOF' || exit 1
import hashlib, json, sys
want = json.load(open(sys.argv[1]))["sepolia"]["trusted_deployment_sha256"]
got = hashlib.sha256(open(sys.argv[2], "rb").read()).hexdigest()
if got != want:
    sys.exit(f"entrypoint: the volume's trusted-deployment.json is {got}, protocol/pins.json pins {want}")
EOF
  local near_key
  near_key="$(sed -n 's/^NEARAI_API_KEY=//p' "$SECRETS" | tail -n 1)"
  [ -n "$near_key" ] || die "NEARAI_API_KEY is missing from docker/.env"

  permissions
  rm -rf /data/pids   # a hard stop leaves them; run.sh's process watch would read them as dead processes
  chown zk:zk "$RUN_DIR"
  chmod 0700 "$RUN_DIR"
  grep -v -e '^NEARAI_API_KEY=' -e '^DEPLOYER_PRIVATE_KEY=' "$SECRETS" > "$RUN_DIR/env"
  chown zk:zk "$RUN_DIR/env"
  chmod 0400 "$RUN_DIR/env"

  # Each user starts from an empty environment plus what it needs.
  env -i PATH="$CLEAN_PATH" HOME=/data/near PYTHONUNBUFFERED=1 NEARAI_API_KEY="$near_key" \
    setpriv --reuid=near --regid=near --clear-groups /usr/local/bin/sidecar.sh &
  local sidecar=$!
  unset near_key
  env -i PATH="$CLEAN_PATH" HOME=/data PYTHONUNBUFFERED=1 ENV_FILE="$RUN_DIR/env" STATE=/data \
    GATEWAY_HOST=0.0.0.0 RUN_EXIT_ON_DEATH=1 \
    setpriv --reuid=zk --regid=zk --clear-groups /srv/Server/run.sh &
  local runner=$!

  stop() {
    kill -TERM "$sidecar" "$runner" 2>/dev/null || true
    wait "$sidecar" "$runner" 2>/dev/null || true
  }
  trap 'stop; exit 0' TERM INT
  set +e
  wait -n "$sidecar" "$runner"
  set -e
  echo "entrypoint: a process exited (logs in /data/logs, /data/near/sidecar.log); stopping the rest" >&2
  stop
  exit 1
}

check() {
  local k p
  for k in NEARAI_API_KEY CHALLENGER_PRIVATE_KEY ZKAPI_STATE_SEED ZKAPI_CLEAR_SEED ZKAPI_ROUTSTR_SETTLE_SECRET; do
    echo "$k:"
    for p in /proc/[0-9]*; do
      tr '\0' '\n' < "$p/environ" 2>/dev/null | grep -q "^$k=" \
        && echo "  $(cat "$p/comm") pid=${p#/proc/} uid=$(stat -c %u "$p")"
    done
  done
}

case "${1:-run}" in
  seed) seed ;;
  run) run ;;
  check) check ;;
  *) die "usage: entrypoint.sh [run|seed|check]" ;;
esac
