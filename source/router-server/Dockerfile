# @pipeline routstr-node
# One image: a routstr-confidential v3 node (jooray/routstr-core, branch confidential-2pc) and its cu-sidecar
# (jooray/routstr-confidential), with NEAR AI Cloud as the provider. The sidecar holds the NEAR key and listens on
# 127.0.0.1 only; the node, on port 8000, never gets the key.
#
#   docker build -t paws-router router-server
#   docker run --rm --env-file router-server/.env -p 127.0.0.1:8000:8000 -v paws-router:/data paws-router
#
# Upstream code is fetched at the pinned commits (git checks the commit hash), not copied into this repo.
# The base images are multi-arch, so the same file builds linux/arm64 (AWS Graviton, Apple Silicon) and linux/amd64.

ARG RC_COMMIT=5e89c2ede8b117558501965bfde47565b752c2f1
ARG CORE_COMMIT=aa66d1a8458113b5004d9f9783d1db5508d31d2b

# rust:1.97.1-bookworm, the toolchain upstream pins (crypto/rust-toolchain.toml), by digest as upstream's
# Containerfile.sidecar does.
FROM docker.io/library/rust@sha256:0e2bcaef56d041a486784e54104a81aebe0da44bd03019bd70bc0401e42e4a97 AS sidecar
ARG RC_COMMIT
WORKDIR /src
RUN git init -q . \
    && git fetch -q --depth 1 https://github.com/jooray/routstr-confidential.git "$RC_COMMIT" \
    && git checkout -q FETCH_HEAD \
    && test "$(git rev-parse HEAD)" = "$RC_COMMIT"
ENV CARGO_TARGET_DIR=/target CU_BUILD_COMMIT=${RC_COMMIT}
RUN cd crypto && cargo build --release --locked -p cu-sidecar

# The node: routstr-core's own Dockerfile, at the pinned commit.
FROM ghcr.io/astral-sh/uv:python3.14-bookworm-slim@sha256:7cf77f594be8042dab6daa9fe326f90962252268b4f120a7f5dccce4d947e6c1
ARG CORE_COMMIT
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        git ca-certificates build-essential pkg-config libffi-dev libsecp256k1-dev autoconf automake libtool \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
RUN git init -q . \
    && git fetch -q --depth 1 https://github.com/jooray/routstr-core.git "$CORE_COMMIT" \
    && git checkout -q FETCH_HEAD \
    && test "$(git rev-parse HEAD)" = "$CORE_COMMIT" \
    && rm -rf .git .env.example tests/integration/.env.example
RUN uv sync --frozen --no-dev --no-install-project

COPY --from=sidecar /target/release/cu-sidecar /usr/local/bin/cu-sidecar
COPY offer.near.json /etc/paws-router/offer.json
COPY entrypoint.sh /usr/local/bin/paws-router
COPY seed.py /etc/paws-router/seed.py
COPY seed-key /usr/local/bin/seed-key

RUN useradd --system --uid 10001 --home-dir /data router && mkdir -p /data && chown router:router /data \
    && rm -rf /app/logs && ln -s /data/logs /app/logs
USER router
ENV PYTHONPATH=/app PYTHONUNBUFFERED=1 PATH=/app/.venv/bin:$PATH
VOLUME /data
EXPOSE 8000
ENTRYPOINT ["/usr/local/bin/paws-router"]
