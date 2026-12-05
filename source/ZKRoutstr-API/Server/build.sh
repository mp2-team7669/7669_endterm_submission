#!/usr/bin/env bash
# @pipeline zkapi-payment
# Builds everything the server runs, natively (no Docker), from the sources fetch.sh downloaded:
#   zkAPI: zkapi (serverd, db init, signing-keys), zkapi-indexerd, zkapi-challenged, with the single-party dev setup
#          (zkapi-proof/dev-setup, as zkAPI's own acceptance builds); the vault and demo contracts; the challenge signer.
#   routstr-confidential: cu-sidecar (holds the NEAR key), cu-prover and cu-2pc (the client's 2PC/ZK helpers).
#   routstr-core: the node's Python environment.
set -euo pipefail
cd "$(dirname "$0")"
export PATH="$HOME/.foundry/bin:$PATH"

for tool in cargo forge node npm uv; do
  command -v "$tool" >/dev/null || { echo "missing: $tool (see README.md, Prerequisites)" >&2; exit 1; }
done

(cd zkapi && cargo build --locked --release --features zkapi-proof/dev-setup \
  -p zkapi-cli --bin zkapi -p zkapi-indexerd --bin zkapi-indexerd -p zkapi-serverd --bin zkapi-challenged)
# Anvil drills only (tests/05-overcharge.sh, run.sh's serverd_overcharge): zkAPI's adversarial serverd, in its own
# target directory; a release build has no --adversary flag.
(cd zkapi && cargo build --locked --release --target-dir target/adversary \
  --features zkapi-cli/adversary,zkapi-proof/dev-setup -p zkapi-cli --bin zkapi)
# FOUNDRY_OFFLINE: solc 0.8.28 must already be in ~/.svm (README.md, Prerequisites); forge never downloads.
(cd zkapi/protocol/contracts && FOUNDRY_OFFLINE=true forge build)
(cd zkapi/demo/contracts && FOUNDRY_OFFLINE=true forge build)
npm ci --prefix zkapi/docker/aws/signer --ignore-scripts --no-audit --no-fund

(cd routstr-confidential/crypto && CU_BUILD_COMMIT="$(cat ../.pinned-commit)" \
  cargo build --release --locked -p cu-sidecar -p zkbench -p twopc)
# The workspace builds into zkbench/target; run-sidecar.sh and the client name crypto/target.
ln -sfn zkbench/target routstr-confidential/crypto/target
(cd routstr-confidential/crypto/client && npm ci --ignore-scripts --no-audit --no-fund)

(cd routstr-core && uv sync --frozen)
echo "built"
