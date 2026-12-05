#!/usr/bin/env bash
# @pipeline zkapi-payment
# Starts cu-sidecar, the only process that holds NEARAI_API_KEY, exactly as router-server/entrypoint.sh does
# (same offer file, same flags), natively instead of in Docker. It reads one line of Server/.env, NEARAI_API_KEY,
# and nothing else from it. The node reaches it on 127.0.0.1:7444 with the token in state/sidecar.token.
#
# This file is meant to be write-protected for Claude (see README.md, "Permissions"): it is the one command allowed
# to run outside Claude's sandbox, because it is the one that reads .env.
set -euo pipefail
cd "$(dirname "$0")"

NEARAI_API_KEY=$(sed -n 's/^NEARAI_API_KEY=//p' .env | tail -n 1)
if [ -z "$NEARAI_API_KEY" ]; then
  echo "NEARAI_API_KEY is missing from Server/.env" >&2
  exit 1
fi
CU_SIDECAR_TOKEN=$(cat state/sidecar.token)
export NEARAI_API_KEY CU_SIDECAR_TOKEN

mkdir -p state/runs state/logs
exec >> state/logs/sidecar.log 2>&1
exec routstr-confidential/crypto/target/release/cu-sidecar --listen 127.0.0.1:7444 --upstream cloud-api.near.ai:443 \
  --key-env NEARAI_API_KEY --token-env CU_SIDECAR_TOKEN --offer ../../router-server/offer.near.json --node-settles \
  --runs-dir state/runs --runs-keep-hours 0
