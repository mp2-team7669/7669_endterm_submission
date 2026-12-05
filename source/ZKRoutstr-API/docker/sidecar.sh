#!/usr/bin/env bash
# @pipeline zkapi-payment
# The container's Server/run-sidecar.sh, as user near: the two processes that hold NEARAI_API_KEY, both on loopback.
#   cu-sidecar  127.0.0.1:7444  the 2PC-TLS relay with NEAR's E2EE header fields (Server/offer.e2ee.json)
#   sigproxy    127.0.0.1:7445  NEAR's reply signatures, for the node's sid-gated signature route
# entrypoint.sh passes the key in this process's environment (it is never in a file near or zk can read). The node
# reaches both with /data/sidecar.token. If either exits, both stop and so does the container.
set -euo pipefail
cd /srv/Server
: "${NEARAI_API_KEY:?entrypoint.sh passes NEARAI_API_KEY}"
CU_SIDECAR_TOKEN="$(cat /data/sidecar.token)"
export NEARAI_API_KEY CU_SIDECAR_TOKEN

mkdir -p /data/near/runs
exec >> /data/near/sidecar.log 2>&1
routstr-confidential/crypto/target/release/cu-sidecar --listen 127.0.0.1:7444 --upstream cloud-api.near.ai:443 \
  --key-env NEARAI_API_KEY --token-env CU_SIDECAR_TOKEN --offer offer.e2ee.json --node-settles \
  --runs-dir /data/near/runs --runs-keep-hours 0 &
sidecar=$!
python3 sigproxy.py &
sigproxy=$!
trap 'kill -TERM "$sidecar" "$sigproxy" 2>/dev/null || true' EXIT INT TERM
set +e
wait -n "$sidecar" "$sigproxy"
echo "sidecar.sh: cu-sidecar or sigproxy exited" >&2
exit 1
