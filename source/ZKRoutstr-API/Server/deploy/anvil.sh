#!/usr/bin/env bash
# @pipeline zkapi-payment
# A local chain for the whole stack: Anvil with Sepolia's chain ID (as zkAPI's acceptance harness runs it), a fresh
# state/anvil.env (Anvil's public dev accounts, throwaway seeds and secrets), then deploy/deploy.sh. Anvil keeps
# running in the background (state/anvil.pid); `deploy/anvil.sh stop` stops it. No Sepolia ETH is involved.
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.foundry/bin:$PATH"
mkdir -p state/logs state/deploy

if [ "${1:-}" = stop ]; then
  [ -f state/anvil.pid ] && kill "$(cat state/anvil.pid)" 2>/dev/null || true
  rm -f state/anvil.pid
  exit 0
fi

if cast chain-id --rpc-url http://127.0.0.1:8545 >/dev/null 2>&1; then
  # An Anvil already runs (from an earlier start): back to its genesis, a clean chain with the same accounts.
  cast rpc --rpc-url http://127.0.0.1:8545 anvil_reset >/dev/null
  # The reset also rewinds the clock to Anvil's own start: bring block time back to the wall clock.
  cast rpc --rpc-url http://127.0.0.1:8545 evm_setNextBlockTimestamp "$(date +%s)" >/dev/null
  cast rpc --rpc-url http://127.0.0.1:8545 evm_mine >/dev/null
  echo "reset the running Anvil to genesis"
else
  # 1 s blocks, so confirmations, the finalized tag and the servers' root freshness keep moving.
  anvil --host 127.0.0.1 --port 8545 --chain-id 11155111 --block-time 1 --slots-in-an-epoch 1 \
    --config-out state/anvil-accounts.json > state/logs/anvil.log 2>&1 &
  echo $! > state/anvil.pid
  for _ in $(seq 50); do
    cast chain-id --rpc-url http://127.0.0.1:8545 >/dev/null 2>&1 && break
    sleep 0.2
  done
fi

acct() { python3 -c 'import json,sys; d=json.load(open("state/anvil-accounts.json")); print(d[sys.argv[1]][int(sys.argv[2])])' "$@"; }
seed() { printf '0x%s' "$(openssl rand -hex 31)"; }
umask 077
cat > state/anvil.env <<EOF
# Written by deploy/anvil.sh: Anvil's public dev accounts and throwaway seeds. Never use on a public chain.
CHAIN_ID=11155111
RPC_URL=http://127.0.0.1:8545
DEPLOYER_PRIVATE_KEY=$(acct private_keys 0)
OWNER=$(acct available_accounts 0)
TREASURY=$(acct available_accounts 2)
CHALLENGER_PRIVATE_KEY=$(acct private_keys 1)
CHALLENGER_ADDRESS=$(acct available_accounts 1)
ZKAPI_STATE_SEED=$(seed)
ZKAPI_CLEAR_SEED=$(seed)
CHALLENGE_PERIOD_SECONDS=3600
MAX_PAUSE_DURATION_SECONDS=7200
NOTE_TTL_SECONDS=2592000
REQUEST_CHARGE_CAP=100000
MIN_DEPOSIT=1000000
LEASE_TTL_SECONDS=60
SETTLEMENT_GRACE_SECONDS=30
SETTLEMENT_DEADLINE_SECONDS=930
SETTLEMENT_POLL_SECONDS=10
RAISE_LEAD_SECONDS=600
ZKAPI_GWEI_PER_1K_IN=30
ZKAPI_GWEI_PER_1K_OUT=170
ZKAPI_SESSION_FEE_GWEI=50
ZKAPI_ROUTSTR_SETTLE_SECRET=$(openssl rand -hex 32)
EOF
ENV_FILE=state/anvil.env FINALIZE_CONFIRMATIONS=1 GAS_MULTIPLIER=130 deploy/deploy.sh
