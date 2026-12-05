#!/usr/bin/env bash
# @pipeline zkapi-payment
# Runs the server natively, in the foreground, in this order: zkapi-indexerd, zkapi serverd (with its loopback settle
# listener), the challenge signer, zkapi-challenged, the routstr-confidential node, the gateway (gateway/gateway.mjs, the public port 8080).
# cu-sidecar, the one process holding NEARAI_API_KEY, is started separately by run-sidecar.sh (README.md §7).
#
#   ENV_FILE=state/anvil.env ./run.sh     # Anvil (after deploy/anvil.sh)
#   ENV_FILE=.env ./run.sh                # Sepolia (after deploy/deploy.sh)
#
# Ctrl-C stops everything. Logs: state/logs/<name>.log. While it runs, a line "stop <name>" or "start <name>"
# appended to state/control stops or restarts one process, "kill <name>" kills it with SIGKILL (the crash tests),
# and "quit" ends the run.
# Ports, all on 127.0.0.1 (7000 is macOS AirPlay): node 7040, serverd 7010 (settle 7011), indexer 7020, signer 7030, challenger status 7031,
# sidecar 7444, sigproxy 7445 (both started by run-sidecar.sh), gateway 8080.
set -euo pipefail
cd "$(dirname "$0")"
: "${ENV_FILE:?set ENV_FILE (.env or state/anvil.env)}"
set -a
# shellcheck disable=SC1090
. "$ENV_FILE"
set +a
# Server/.env also holds keys no process here needs (the NEAR key is the sidecar's, the deployer key the deploy's),
# and keys only one process needs: drop the first, keep the second in this shell only (passed explicitly below).
unset NEARAI_API_KEY DEPLOYER_PRIVATE_KEY
export -n CHALLENGER_PRIVATE_KEY ZKAPI_STATE_SEED ZKAPI_CLEAR_SEED
# STATE: the state folder (the Docker image sets /data; docker/README.md).
STATE="${STATE:-$PWD/state}"
if ls "$STATE"/*.moved-to-docker >/dev/null 2>&1; then
  echo "this state was moved to the Docker volume (docker/seed-state.sh): run the container, not run.sh." >&2
  echo "Running natively again on purpose (Anvil, or the volume copied back)? Remove $STATE/*.moved-to-docker first." >&2
  exit 1
fi
SETUP="$PWD/zkapi/protocol/setup/v2-concession-dev"
BIN="$PWD/zkapi/target/release"
MANIFEST="$STATE/deploy/trusted-deployment.json"
field() { python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["trusted_deployment"][sys.argv[2]])' "$MANIFEST" "$1"; }
VAULT="$(field contract_address)"
DEPLOY_BLOCK="$(field deploy_block)"
# The node signs these in its offer's zkapi block (protocol v1 section 3); the client checks them against its pins.
DEPLOYMENT_ID="$(field deployment_id)"
DEPLOYMENT_SHA256="$(python3 -c 'import hashlib,sys; print(hashlib.sha256(open(sys.argv[1],"rb").read()).hexdigest())' "$MANIFEST")"
W=$((LEASE_TTL_SECONDS + SETTLEMENT_GRACE_SECONDS + SETTLEMENT_DEADLINE_SECONDS))
FEE_CAP_WEI=100000000000      # 100 gwei: the highest maxFeePerGas the challenge signer signs
TIP_CAP_WEI=10000000000       # 10 gwei
TIP_WEI=1000000000            # 1 gwei

mkdir -p "$STATE/logs" "$STATE/pids"
: > "$STATE/control"
# The node <-> sidecar shared secret (both on this machine, loopback only).
[ -s "$STATE/sidecar.token" ] || (umask 077 && openssl rand -hex 24 > "$STATE/sidecar.token")

run_indexer() {
  exec "$BIN/zkapi-indexerd" --listen 127.0.0.1:7020 --rpc-url "$RPC_URL" --contract-address "$VAULT" \
    --from-block "$DEPLOY_BLOCK" --poll-interval-ms 1000 --chain-id "$CHAIN_ID" --confirmations 2 \
    --cursor-path "$STATE/indexer.json" --bootstrap-from-state
}
run_serverd() {
  # The seeds and the settle secret reach serverd from the environment, never the command line.
  exec env ZKAPI_STATE_SEED="$ZKAPI_STATE_SEED" ZKAPI_CLEAR_SEED="$ZKAPI_CLEAR_SEED" \
    ZKAPI_ROUTSTR_SETTLE_SECRET="$ZKAPI_ROUTSTR_SETTLE_SECRET" \
    "$BIN/zkapi" --chain-id "$CHAIN_ID" --contract-address "$VAULT" --request-charge-cap "$REQUEST_CHARGE_CAP" \
    --proof-setup-dir "$SETUP" serverd --listen 127.0.0.1:7010 --routstr-settle-listen 127.0.0.1:7011 \
    --openrouter-lease-ttl-seconds "$LEASE_TTL_SECONDS" \
    --openrouter-settlement-grace-seconds "$SETTLEMENT_GRACE_SECONDS" \
    --openrouter-settlement-poll-seconds "$SETTLEMENT_POLL_SECONDS" \
    --openrouter-settlement-deadline-seconds "$SETTLEMENT_DEADLINE_SECONDS" \
    --deployment "$MANIFEST" --native-billing-rpc-url "$RPC_URL" \
    --native-price-feed-address 0x694AA1769357215DE4FAC081bf1f309aDC325306 \
    --db-path "$STATE/server.db" --indexer-url http://127.0.0.1:7020
}
# Anvil drills only (tests/05-overcharge.sh): serverd built with zkAPI's `adversary` feature into its own target
# directory, signing every successor one gwei above the request's bound. `stop serverd`, then
# `start serverd_overcharge`; and back.
run_serverd_overcharge() {
  [ "$CHAIN_ID" = 11155111 ] && [ "$RPC_URL" = http://127.0.0.1:8545 ] || { echo "Anvil only" >&2; exit 1; }
  BIN_ADV="$PWD/zkapi/target/adversary/release"
  exec env ZKAPI_STATE_SEED="$ZKAPI_STATE_SEED" ZKAPI_CLEAR_SEED="$ZKAPI_CLEAR_SEED" \
    ZKAPI_ROUTSTR_SETTLE_SECRET="$ZKAPI_ROUTSTR_SETTLE_SECRET" \
    "$BIN_ADV/zkapi" --chain-id "$CHAIN_ID" --contract-address "$VAULT" --request-charge-cap "$REQUEST_CHARGE_CAP" \
    --proof-setup-dir "$SETUP" --adversary overcharge serverd --listen 127.0.0.1:7010 --routstr-settle-listen 127.0.0.1:7011 \
    --openrouter-lease-ttl-seconds "$LEASE_TTL_SECONDS" \
    --openrouter-settlement-grace-seconds "$SETTLEMENT_GRACE_SECONDS" \
    --openrouter-settlement-poll-seconds "$SETTLEMENT_POLL_SECONDS" \
    --openrouter-settlement-deadline-seconds "$SETTLEMENT_DEADLINE_SECONDS" \
    --deployment "$MANIFEST" --native-billing-rpc-url "$RPC_URL" \
    --native-price-feed-address 0x694AA1769357215DE4FAC081bf1f309aDC325306 \
    --db-path "$STATE/server.db" --indexer-url http://127.0.0.1:7020
}
run_signer() {
  exec env ZKAPI_CHALLENGE_CHAIN_ID="$CHAIN_ID" ZKAPI_CHALLENGE_PRIVATE_KEY="$CHALLENGER_PRIVATE_KEY" \
    ZKAPI_CHALLENGE_VAULT="$VAULT" ZKAPI_CHALLENGE_RPC_URL="$RPC_URL" ZKAPI_CHALLENGE_PORT=7030 \
    ZKAPI_CHALLENGE_MAX_FEE_PER_GAS_WEI="$FEE_CAP_WEI" ZKAPI_CHALLENGE_MAX_PRIORITY_FEE_PER_GAS_WEI="$TIP_CAP_WEI" \
    ZKAPI_CHALLENGE_PRIORITY_FEE_PER_GAS_WEI="$TIP_WEI" ZKAPI_CHALLENGE_RETIRE_ON_MISS=true \
    ZKAPI_CHALLENGE_MAX_GAS=2000000 \
    node zkapi/docker/aws/signer/server.mjs
}
run_challenger() {
  # Its RPC is the signer, which signs only the vault's challenge calls and forwards everything else.
  exec "$BIN/zkapi-challenged" --rpc-url http://127.0.0.1:7030 --indexer-url http://127.0.0.1:7020 \
    --sender "$CHALLENGER_ADDRESS" --deployment "$MANIFEST" --from-block "$DEPLOY_BLOCK" --confirmations 2 \
    --db-path "$STATE/server.db" --checkpoint "$STATE/challenger.json" --proof-setup-dir "$SETUP" \
    --max-fee-per-gas-wei "$FEE_CAP_WEI" --max-priority-fee-per-gas-wei "$TIP_CAP_WEI" \
    --priority-fee-per-gas-wei "$TIP_WEI" --status-listen 127.0.0.1:7031 \
    --raise-lead-seconds "$RAISE_LEAD_SECONDS" --settlement-window-seconds "$W" \
    --settlement-poll-seconds "$SETTLEMENT_POLL_SECONDS" --retire-on-miss true
}
run_node() {
  cd routstr-core
  export DATABASE_URL="sqlite+aiosqlite:///$STATE/node.db"
  .venv/bin/python -c "from routstr.core.db import run_migrations; run_migrations()"
  .venv/bin/python ../node/seed.py "$STATE/node.db"
  # As router-server/entrypoint.sh, plus: no connection deposit (a zkAPI session holds none; the signed offer must
  # say 0), and the zkAPI backend's endpoints, peg and settle secret. The node never gets the NEAR key.
  exec env -u ZKAPI_STATE_SEED -u ZKAPI_CLEAR_SEED -u DEPLOYER_PRIVATE_KEY -u CHALLENGER_PRIVATE_KEY -u NEARAI_API_KEY \
    CONFIDENTIAL_SIDECAR_URL=http://127.0.0.1:7444 \
    CONFIDENTIAL_SIDECAR_TOKEN="$(cat "$STATE/sidecar.token")" \
    CONFIDENTIAL_SIGNATURE_URL=http://127.0.0.1:7445 \
    CONFIDENTIAL_IDLE_TIMEOUT_S=45 CONFIDENTIAL_CONNECTION_DEPOSIT_MSAT=0 \
    CONFIDENTIAL_TRUSTED_PROXIES='["127.0.0.1"]' CONFIDENTIAL_CLIENT_IP_HEADER=cf-connecting-ip \
    ROUTSTR_FIXED_BTC_USD=58000 LITELLM_LOCAL_MODEL_COST_MAP=True AUTO_GENERATE_NSEC=true RELAYS='["ws://127.0.0.1:9"]' ENABLE_ANALYTICS_SHARING=false \
    ZKAPI_SERVERD_URL=http://127.0.0.1:7010 ZKAPI_SETTLE_URL=http://127.0.0.1:7011 \
    ZKAPI_DEPLOYMENT_ID="$DEPLOYMENT_ID" ZKAPI_DEPLOYMENT_SHA256="$DEPLOYMENT_SHA256" \
    .venv/bin/uvicorn routstr.core.main:app --host 127.0.0.1 --port 7040 --workers 1 \
    --ws-ping-interval 20 --ws-ping-timeout 300 --no-access-log
}
run_gateway() {
  exec node gateway/gateway.mjs 8080
}

ORDER="indexer serverd signer challenger node gateway"
start() {
  ("run_$1") >> "$STATE/logs/$1.log" 2>&1 &
  echo $! > "$STATE/pids/$1"
  echo "started $1 (pid $!)"
}
stop() {
  local pid
  pid="$(cat "$STATE/pids/$1" 2>/dev/null || true)"
  [ -n "$pid" ] && kill "$pid" 2>/dev/null && wait "$pid" 2>/dev/null || true
  rm -f "$STATE/pids/$1"
  echo "stopped $1"
}
crash() { # SIGKILL: no shutdown handler runs (the crash tests)
  local pid
  pid="$(cat "$STATE/pids/$1" 2>/dev/null || true)"
  [ -n "$pid" ] && kill -9 "$pid" 2>/dev/null && wait "$pid" 2>/dev/null || true
  rm -f "$STATE/pids/$1"
  echo "killed $1"
}
stop_all() {
  for name in gateway node challenger signer serverd serverd_overcharge indexer; do stop "$name"; done
}
trap stop_all EXIT
trap 'exit 0' INT TERM

for name in $ORDER; do
  start "$name"
  # serverd checks its seeds against the vault and reads the root before it serves: give each a moment.
  sleep 2
done
echo "running; gateway on http://127.0.0.1:8080 (README.md §7: start run-sidecar.sh, then cloudflared)"
while sleep 1; do
  # RUN_EXIT_ON_DEATH=1 (the Docker image): a process that exits ends the run, and the container with it.
  if [ -n "${RUN_EXIT_ON_DEATH:-}" ]; then
    for f in "$STATE"/pids/*; do
      [ -e "$f" ] || continue
      kill -0 "$(cat "$f")" 2>/dev/null || { echo "${f##*/} exited (state/logs/${f##*/}.log)" >&2; exit 1; }
    done
  fi
  [ -s "$STATE/control" ] || continue
  commands="$(cat "$STATE/control")"
  : > "$STATE/control"
  while read -r verb name; do
    case "$verb" in
      stop) stop "$name" ;;
      start) start "$name" ;;
      kill) crash "$name" ;;
      quit) exit 0 ;;
    esac
  done <<< "$commands"
done
