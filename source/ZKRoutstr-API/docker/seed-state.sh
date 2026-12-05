#!/usr/bin/env bash
# @pipeline zkapi-payment
# Moves the native server's Sepolia state to the container, once, on the host (macOS or Linux, python3 only):
#   1. refuses unless the native server is stopped: it takes the locks serverd, the indexer and the challenger hold
#      while they run (no-wait), and keeps them until the copy is done;
#   2. checks the deployment file against protocol/pins.json;
#   3. copies into docker/seed/ (0700, gitignored): server.db and node.db through SQLite's backup API (a consistent
#      copy that includes the WAL), then routstr_secret.key (decrypts the node key in node.db), indexer.json,
#      challenger.json, sidecar.token, deploy/{trusted-deployment,deployment}.json. Nothing else: no backups, Anvil
#      files, runs or logs;
#   4. checks both copies (PRAGMA integrity_check);
#   5. renames Server/state's databases to *.moved-to-docker, so run.sh refuses to start on them: one vault, one
#      server, one nullifier database.
# Then docker/README.md's `docker run … seed` copies docker/seed/ into the volume.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
exec python3 - "$here/../Server/state" "$here/seed" "$here/../protocol/pins.json" <<'EOF'
import fcntl, hashlib, json, os, shutil, sqlite3, sys

state, out, pins = (os.path.realpath(p) for p in sys.argv[1:4])
if os.path.exists(out):
    sys.exit(f"{out} exists: a seed was already staged (delete it only if the volume is not seeded from it)")
if any(n.endswith(".moved-to-docker") for n in os.listdir(state)):
    sys.exit(f"{state} was already moved to Docker")

held = []
for name in ("server.db.server-writer.lock", "indexer.json.lock", "challenger.lock"):
    path = os.path.join(state, name)
    if not os.path.exists(path):
        continue
    f = open(path, "a")
    try:
        fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        sys.exit(f"{name} is held: the native server is running. Stop run.sh (and run-sidecar.sh, cloudflared) first.")
    held.append(f)

manifest = os.path.join(state, "deploy", "trusted-deployment.json")
want = json.load(open(pins))["sepolia"]["trusted_deployment_sha256"]
got = hashlib.sha256(open(manifest, "rb").read()).hexdigest()
if got != want:
    sys.exit(f"{manifest} is {got}; protocol/pins.json pins {want}: not the Sepolia state")

os.makedirs(os.path.join(out, "deploy"), mode=0o700)
os.chmod(out, 0o700)
for db in ("server.db", "node.db"):
    src = sqlite3.connect(f"file:{os.path.join(state, db)}?mode=ro", uri=True)
    dst = sqlite3.connect(os.path.join(out, db))
    src.backup(dst)
    src.close()
    ok = dst.execute("PRAGMA integrity_check").fetchone()[0]
    dst.close()
    if ok != "ok":
        sys.exit(f"the copy of {db} fails integrity_check: {ok}")
    print(f"copied {db} (integrity ok)")
for f in ("routstr_secret.key", "indexer.json", "challenger.json", "sidecar.token",
          "deploy/trusted-deployment.json", "deploy/deployment.json"):
    if not os.path.exists(os.path.join(state, f)):
        sys.exit(f"{state}/{f} is missing")
    shutil.copy2(os.path.join(state, f), os.path.join(out, f))
    print(f"copied {f}")

for db in ("server.db", "node.db"):
    for suffix in ("", "-wal", "-shm"):
        p = os.path.join(state, db + suffix)
        if os.path.exists(p):
            os.rename(p, p + ".moved-to-docker")
print(f"staged in {out}; Server/state's databases renamed to *.moved-to-docker (run.sh now refuses this state)")
print("next: docker volume create zkroutstr-data, then the seed command in docker/README.md")
EOF
