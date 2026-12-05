#!/usr/bin/env bash
# @pipeline zkapi-payment
# Deploys the zkAPI vault (Poseidon runtime, folded Groth16 adapter, native-ETH vault revision 4) with zkAPI's own
# demo/contracts/script/Deploy.s.sol, finalizes the manifest with scripts/expected-codehashes.mjs, writes the profile
# both sides read (state/deploy/trusted-deployment.json, scripts/deployment-profile.mjs) and binds serverd's
# database to it (`zkapi db init`). Every command and variable is zkAPI's (docs/deployment.md).
#
#   ENV_FILE=.env deploy/deploy.sh             # Sepolia: SENDS TRANSACTIONS from DEPLOYER_PRIVATE_KEY (you run it)
#   ENV_FILE=state/anvil.env deploy/deploy.sh  # Anvil (deploy/anvil.sh calls it)
#   ENV_FILE=.env deploy/deploy.sh resume      # after a failure past the broadcast: finalize the contracts already
#                                              # deployed, without sending anything again
#
# PUBLIC_URL (the tunnel, or http://127.0.0.1:8080 on Anvil) is recorded in the profile as the server and indexer
# URL; FINALIZE_CONFIRMATIONS defaults to 64 (docs/deployment.md), 1 on Anvil.
set -euo pipefail
cd "$(dirname "$0")/.."
: "${ENV_FILE:?set ENV_FILE (.env or state/anvil.env)}"
set -a
# shellcheck disable=SC1090
. "$ENV_FILE"
set +a
: "${RPC_URL:?}" "${DEPLOYER_PRIVATE_KEY:?}" "${OWNER:?}" "${TREASURY:?}" "${ZKAPI_STATE_SEED:?}" "${ZKAPI_CLEAR_SEED:?}"
export PATH="$HOME/.foundry/bin:$PATH"
PUBLIC_URL="${PUBLIC_URL:-http://127.0.0.1:8080}"
SETUP="$PWD/zkapi/protocol/setup/v2-concession-dev"
OUT="$PWD/state/deploy"
# Deploy.s.sol may write only under zkapi/.demo (fs_permissions in demo/contracts/foundry.toml).
DEMO="$PWD/zkapi/.demo"
mkdir -p "$OUT" "$DEMO" state/logs
BROADCAST="$PWD/zkapi/demo/contracts/broadcast/Deploy.s.sol/$CHAIN_ID/run-latest.json"
CONFIRMATIONS="${FINALIZE_CONFIRMATIONS:-64}"
# Sepolia prices state creation under EIP-8037 (1,530 gas per byte of deployed code, not 200), which forge's local
# simulation does not model: the real cost measured with eth_estimateGas is 6.9 to 7.2 times the simulated one
# (Poseidon 26.0M gas against 3.6M). Gas limits are therefore 10 times the simulation. The excess is state gas,
# exempt from EIP-7825's 2^24 cap, and unused gas is refunded. Anvil (no EIP-8037, 30M blocks) uses forge's 130%.
GAS_MULTIPLIER="${GAS_MULTIPLIER:-1000}"
RESUME=0
if [ "${1:-}" = resume ]; then
  RESUME=1
  [ -f "$DEMO/deployment.json.pending" ] && [ -f "$BROADCAST" ] \
    || { echo "nothing to resume: no broadcast deployment in $DEMO" >&2; exit 1; }
else
  rm -f "$DEMO/deployment.json.pending"
fi
ZKAPI="$PWD/zkapi/target/release/zkapi"
W=$((LEASE_TTL_SECONDS + SETTLEMENT_GRACE_SECONDS + SETTLEMENT_DEADLINE_SECONDS))

# The vault's immutable public keys, derived by zkAPI from the seeds (prints only the public keys).
keys="$("$ZKAPI" signing-keys)"
key() { python3 -c 'import json,sys; d=json.loads(sys.argv[1]); print(d[sys.argv[2]][sys.argv[3]])' "$keys" "$1" "$2"; }

if [ "$RESUME" = 0 ]; then
echo "== Deploy.s.sol on chain $CHAIN_ID (challenge period ${CHALLENGE_PERIOD_SECONDS}s, cap ${REQUEST_CHARGE_CAP} gwei)"
(cd zkapi/demo/contracts && env \
  PRIVATE_KEY="$DEPLOYER_PRIVATE_KEY" OWNER="$OWNER" TREASURY="$TREASURY" CHAIN_ID="$CHAIN_ID" \
  OUTPUT_PATH="$DEMO/deployment.json" SETUP_MANIFEST="$SETUP/manifest.json" \
  STATE_SIGNING_KEY_X="$(key state_signing_key x)" STATE_SIGNING_KEY_Y="$(key state_signing_key y)" \
  CLEARANCE_SIGNING_KEY_X="$(key clearance_signing_key x)" CLEARANCE_SIGNING_KEY_Y="$(key clearance_signing_key y)" \
  CHALLENGE_PERIOD_SECONDS="$CHALLENGE_PERIOD_SECONDS" NOTE_TTL_SECONDS="$NOTE_TTL_SECONDS" \
  MAX_PAUSE_DURATION_SECONDS="$MAX_PAUSE_DURATION_SECONDS" REQUEST_CHARGE_CAP="$REQUEST_CHARGE_CAP" \
  MIN_DEPOSIT="$MIN_DEPOSIT" ALLOW_DEV_SETUP=1 GASLESS=0 FOUNDRY_OFFLINE=true \
  forge script script/Deploy.s.sol --rpc-url "$RPC_URL" --broadcast --gas-estimate-multiplier "$GAS_MULTIPLIER") > state/logs/deploy-forge.log 2>&1 \
  || { tail -40 state/logs/deploy-forge.log >&2; exit 1; }
grep -E "^  (== |Poseidon|Adapter|Vault|Deployed)|deployed at|Transactions saved|ONCHAIN EXECUTION" state/logs/deploy-forge.log || true
fi

# expected-codehashes.mjs refuses to finalize before the newest creation has CONFIRMATIONS blocks; wait for them
# (64 on Sepolia: about 13 minutes).
newest="$(python3 -c 'import json,sys; print(max(int(r["blockNumber"], 16) for r in json.load(open(sys.argv[1]))["receipts"]))' "$BROADCAST")"
until [ $(( $(cast block-number --rpc-url "$RPC_URL") - newest + 1 )) -ge "$CONFIRMATIONS" ]; do
  echo "waiting for $CONFIRMATIONS confirmations of block $newest ..."
  sleep 30
done
echo "== finalize (after $CONFIRMATIONS confirmations)"
cp "$DEMO/deployment.json.pending" "$OUT/deployment.json.pending"
node zkapi/scripts/expected-codehashes.mjs --deployment "$OUT/deployment.json.pending" --rpc "$RPC_URL" \
  --finalize "$OUT/deployment.json" --confirmations "$CONFIRMATIONS" \
  --broadcast-log "$BROADCAST"

echo "== profile and serverd database"
block="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["deployBlock"])' "$OUT/deployment.json")"
# The OA verifier URL is required by the profile format; this deployment has no OA org and never reads it.
node zkapi/scripts/deployment-profile.mjs --finalized "$OUT/deployment.json" \
  --deployment-id "zkroutstr-$CHAIN_ID-$block" --protocol-server-url "$PUBLIC_URL" --indexer-url "$PUBLIC_URL" \
  --rpc-url "$RPC_URL" --verifier-url https://verifier.invalid \
  --price-feed 0x694AA1769357215DE4FAC081bf1f309aDC325306 --settlement-window-seconds "$W" \
  --out "$OUT/trusted-deployment.json"
# A new vault: the indexer's and challenger's checkpoints belong to the old one (the challenger refuses them).
rm -f state/server.db state/indexer.json state/indexer.json.lock state/challenger.json state/challenger.lock
"$ZKAPI" --proof-setup-dir "$SETUP" db init --deployment "$OUT/trusted-deployment.json" --db state/server.db
echo "deployed: $OUT/trusted-deployment.json (copy it to client/deployment.json)"
