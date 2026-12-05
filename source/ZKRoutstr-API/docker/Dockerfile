# @pipeline zkapi-payment
# The ZKRoutstr-API Sepolia server in one image: what Server/run.sh runs (zkapi-indexerd, zkapi serverd and its settle
# listener, the challenge signer, zkapi-challenged, the routstr-confidential node, the gateway) and what
# Server/run-sidecar.sh runs (cu-sidecar, sigproxy). docker/README.md has the build and run commands; build from
# ZKRoutstr-API/:
#
#   docker build -f docker/Dockerfile -t zkroutstr-server .
#
# The upstreams are fetched inside the build by Server/fetch.sh itself: GitHub's archive of each pinned commit, its
# sha256 checked, then the patches applied (git apply stops the build on a patch that does not apply). The image holds
# no secret and no state: secrets come from a read-only file mount, state from the zkroutstr-data volume.

# rust:1.97.1-bookworm, the teammate's digest (routstr-confidential's crypto/rust-toolchain.toml pins 1.97.1).
ARG RUST_IMAGE=docker.io/library/rust@sha256:0e2bcaef56d041a486784e54104a81aebe0da44bd03019bd70bc0401e42e4a97
# The teammate's uv image (Python 3.14, routstr-core's .python-version).
ARG UV_IMAGE=ghcr.io/astral-sh/uv:python3.14-bookworm-slim@sha256:7cf77f594be8042dab6daa9fe326f90962252268b4f120a7f5dccce4d947e6c1
# Node.js for the gateway and the challenge signer (its package.json: node >= 24). Pinned by tag; README.md records
# the digest after the first build.
ARG NODE_IMAGE=docker.io/library/node:24.11.1-bookworm-slim

# --- sources: Server/fetch.sh at the pins, with the E2EE patches, ours and the driver patch -------------------------
FROM ${RUST_IMAGE} AS src
WORKDIR /src/Server
COPY Server/fetch.sh ./
COPY Server/patches ./patches
COPY protocol/driver.patch /src/protocol/driver.patch
RUN ./fetch.sh

# --- zkAPI: zkapi (serverd), zkapi-indexerd, zkapi-challenged, with the dev setup the Sepolia vault was deployed with -
FROM ${RUST_IMAGE} AS zkapi
# zkapi's rust-toolchain.toml pins 1.99.0 (with these components and target); installed explicitly, by exact version.
RUN rustup toolchain install 1.99.0 --profile minimal --component rustfmt,clippy --target wasm32-unknown-unknown
COPY --from=src /src/Server/zkapi /build/zkapi
WORKDIR /build/zkapi
RUN cargo build --locked --release --features zkapi-proof/dev-setup \
    -p zkapi-cli --bin zkapi -p zkapi-indexerd --bin zkapi-indexerd -p zkapi-serverd --bin zkapi-challenged

# --- cu-sidecar (holds the NEAR key at run time) ---------------------------------------------------------------------
FROM ${RUST_IMAGE} AS sidecar
COPY --from=src /src/Server/routstr-confidential /build/routstr-confidential
WORKDIR /build/routstr-confidential/crypto
ENV CARGO_TARGET_DIR=/target
RUN CU_BUILD_COMMIT="$(cat ../.pinned-commit)" cargo build --release --locked -p cu-sidecar

FROM ${NODE_IMAGE} AS node

# --- the runtime -----------------------------------------------------------------------------------------------------
FROM ${UV_IMAGE}
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        ca-certificates openssl build-essential pkg-config libffi-dev libsecp256k1-dev autoconf automake libtool \
    && rm -rf /var/lib/apt/lists/*
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
RUN ln -s /usr/local/lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm

# Server/'s layout, so run.sh runs unchanged from /srv/Server.
WORKDIR /srv/Server
COPY --from=src /src/Server/routstr-core ./routstr-core
RUN cd routstr-core && uv sync --frozen --no-dev \
    && rm -rf logs && ln -s /data/logs/routstr logs
COPY --from=src /src/Server/zkapi/protocol/setup/v2-concession-dev ./zkapi/protocol/setup/v2-concession-dev
COPY --from=src /src/Server/zkapi/docker/aws/signer ./zkapi/docker/aws/signer
RUN npm ci --prefix zkapi/docker/aws/signer --ignore-scripts --no-audit --no-fund
COPY --from=zkapi /build/zkapi/target/release/zkapi /build/zkapi/target/release/zkapi-indexerd \
     /build/zkapi/target/release/zkapi-challenged ./zkapi/target/release/
COPY --from=sidecar /target/release/cu-sidecar ./routstr-confidential/crypto/target/release/cu-sidecar
COPY Server/run.sh Server/sigproxy.py Server/offer.e2ee.json ./
COPY Server/gateway/gateway.mjs ./gateway/gateway.mjs
COPY Server/node/seed.py ./node/seed.py
COPY protocol/pins.json /srv/protocol/pins.json
COPY docker/entrypoint.sh docker/sidecar.sh /usr/local/bin/
RUN chmod 755 /usr/local/bin/entrypoint.sh /usr/local/bin/sidecar.sh

# zk runs run.sh's processes; near runs the two that hold the NEAR key, so zk cannot read their environment.
RUN useradd --system --uid 10001 --user-group --home-dir /data zk \
    && useradd --system --uid 10002 --user-group --home-dir /data/near near

VOLUME /data
EXPOSE 8080
# Starts as root only to read the secret file and hand each user its part (entrypoint.sh).
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
CMD ["run"]
