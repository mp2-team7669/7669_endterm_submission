#!/usr/bin/env bash
# @pipeline zkapi-payment
# The reference client's E2EE transport (e2ee-client.ts, from the teammate's routstr-e2ee-server/client), once:
#   1. PAWS's attestation, E2EE and signature modules and its attestation pins, from this repository at PAWS_COMMIT
#      (git archive; the working tree is not touched): the same code the PAWS app ships.
#   2. This client's dependencies (package.json, package-lock.json; no install scripts run).
# The driver and its Rust helpers come from Server/ (fetch.sh applies protocol/driver.patch, build.sh builds them).
# Everything lands in client/e2ee/.paws and client/e2ee/node_modules (gitignored).
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
paws_commit=427c9d5a7f083bfb215589e3a4e63502bb28cdbf  # main: NEAR's gateway compose of 2026-12-03 pinned, reviewed

mkdir -p "$here/.paws"
git -C "$(git -C "$here" rev-parse --show-toplevel)" archive "$paws_commit" \
  backend/src/llm/{attest,dcap,gpu,pins,pinSchema,e2ee,signature}.ts backend/assets/config/paws.security.json \
  | tar -x -C "$here/.paws"
(cd "$here" && npm ci --ignore-scripts --no-audit --no-fund)
echo "e2ee transport ready: PAWS modules at $paws_commit"
