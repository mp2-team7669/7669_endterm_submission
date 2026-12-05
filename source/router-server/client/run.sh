#!/usr/bin/env bash
# @pipeline routstr-node
# Toy client: one run of upstream's reference driver against the node, through the tunnel, then the replies.
#
#   router-server/client/run.sh <node URL> <node pubkey> <sk-credential> [driver flags...]
#
# e.g. router-server/client/run.sh https://xyz.trycloudflare.com 3f2a... sk-ab12... --requests 2 --prompt "Hi"
# Defaults: --model glm-5.3-flash --max-tokens 300 --http auto --requests 1 (flags given here win).
# The decrypted replies stay on this computer, in router-server/.upstream/runs/.
set -euo pipefail
[ $# -ge 3 ] || { sed -n '4,9p' "$0"; exit 2; }
here="$(cd "$(dirname "$0")/.." && pwd)"
url="$1" pubkey="$2" credential="$3"
shift 3
runs="$here/.upstream/runs"
mkdir -p "$runs"
started="$(mktemp)"
trap 'rm -f "$started"' EXIT
export CU_PROVER="$here/.upstream/target/release/cu-prover" CU_2PC="$here/.upstream/target/release/cu-2pc"
# The driver reads the first occurrence of a flag, so the caller's flags go before the defaults.
(cd "$here/.upstream/routstr-confidential/crypto/client" && node --experimental-strip-types src/driver.ts "$@" \
  --node "$url" --node-pubkey "$pubkey" --trusted-host cloud-api.near.ai --auth "$credential" \
  --runs-dir "$runs" --model glm-5.3-flash --max-tokens 300 --http auto)
# One run directory per connection (framing "1.1" opens one per request).
find "$runs" -mindepth 1 -maxdepth 1 -type d -newer "$started" -exec python3 -I "$here/client/reply.py" {} \;
