#!/usr/bin/env bash
# @pipeline routstr-node
# Starts the cu-sidecar (holds NEARAI_API_KEY, loopback only) and then the routstr node (port 8000, never sees the
# key). If either process exits, the container exits.
set -euo pipefail

: "${NEARAI_API_KEY:?NEARAI_API_KEY is not set (router-server/.env)}"
: "${CU_SIDECAR_TOKEN:?CU_SIDECAR_TOKEN is not set (router-server/.env)}"
if [ "${#CU_SIDECAR_TOKEN}" -lt 16 ]; then
  echo "CU_SIDECAR_TOKEN must be at least 16 characters" >&2
  exit 1
fi

SIDECAR=127.0.0.1:7444
# The node runs from /app (alembic finds migrations/ there); its logs/ is a link to /data/logs, on the volume.
cd /app
export DATABASE_URL="sqlite+aiosqlite:////data/node.db"
mkdir -p /data/runs /data/logs

# Schema first, then the NEAR provider row and its model (idempotent), so the node loads them at startup.
python -c "from routstr.core.db import run_migrations; run_migrations()"
python /etc/paws-router/seed.py provider

cu-sidecar --listen "$SIDECAR" --upstream cloud-api.near.ai:443 --key-env NEARAI_API_KEY \
  --token-env CU_SIDECAR_TOKEN --offer /etc/paws-router/offer.json --node-settles \
  --runs-dir /data/runs --runs-keep-hours 0 &
sidecar_pid=$!

# The node gets the token, never the NEAR key. RELAYS points nowhere: a test node must not announce itself on Nostr.
# AUTO_GENERATE_NSEC makes a throwaway node identity on first start, kept in /data/node.db.
# CONFIDENTIAL_IDLE_TIMEOUT_S stays under the offer's h2.idle_secs (50: NEAR closes idle HTTP/2 after ~65 s).
# CONFIDENTIAL_TRUSTED_PROXIES: exact peer IPs (no CIDR) whose CF-Connecting-IP is believed; default none, so the
# per-address limits see the forwarder. Set it only to an address that nothing but cloudflared connects from.
env -u NEARAI_API_KEY -u CU_SIDECAR_TOKEN \
  CONFIDENTIAL_SIDECAR_URL="http://$SIDECAR" \
  CONFIDENTIAL_SIDECAR_TOKEN="$CU_SIDECAR_TOKEN" \
  CONFIDENTIAL_IDLE_TIMEOUT_S="${CONFIDENTIAL_IDLE_TIMEOUT_S:-45}" \
  CONFIDENTIAL_TRUSTED_PROXIES="${CONFIDENTIAL_TRUSTED_PROXIES:-[]}" \
  CONFIDENTIAL_CLIENT_IP_HEADER="${CONFIDENTIAL_CLIENT_IP_HEADER:-cf-connecting-ip}" \
  AUTO_GENERATE_NSEC=true \
  RELAYS='["ws://127.0.0.1:9"]' \
  ENABLE_ANALYTICS_SHARING=false \
  uvicorn routstr.core.main:app --host 0.0.0.0 --port 8000 --workers 1 \
    --ws-ping-interval 20 --ws-ping-timeout 300 --no-access-log &
node_pid=$!

trap 'kill -TERM "$sidecar_pid" "$node_pid" 2>/dev/null || true' TERM INT
wait -n "$sidecar_pid" "$node_pid"
status=$?
kill -TERM "$sidecar_pid" "$node_pid" 2>/dev/null || true
exit "$status"
