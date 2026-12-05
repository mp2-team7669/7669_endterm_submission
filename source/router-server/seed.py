"""Seed the node's sqlite database (inside the container).

  seed.py provider        the NEAR provider row and its one model, at NEAR's listed price (idempotent)
  seed.py key [MSAT]      a test credential sk-<hex> with a fake balance (default 100,000,000 msat)
  seed.py balance SK      the balance and reservation of that credential, in msat

@pipeline routstr-node
"""

import json
import secrets
import sqlite3
import sys

DB = "/data/node.db"
NEAR_BASE_URL = "https://cloud-api.near.ai/v1"
# z-ai/glm-5.3-flash as NEAR's public /v1/models listed it on 2026-11-27 (USD per token).
MODEL = {
    "id": "z-ai/glm-5.3-flash",
    "name": "GLM 5.3 Flash",
    "context_length": 1048576,
    "pricing": {"prompt": 0.00000008, "completion": 0.0000005},
}


def provider(db: sqlite3.Connection) -> None:
    # No API key on the node's row: only the sidecar holds the NEAR key, so the node's plain (non-confidential)
    # proxy path, which would see the prompt, cannot reach NEAR.
    row = db.execute("select id from upstream_providers where base_url = ?", (NEAR_BASE_URL,)).fetchone()
    if row is None:
        cur = db.execute(
            "insert into upstream_providers (slug, provider_type, base_url, api_key, enabled, provider_fee)"
            " values ('near-ai', 'custom', ?, '', 1, 1.0)",
            (NEAR_BASE_URL,),
        )
        provider_id = cur.lastrowid
    else:
        provider_id = row[0]
    architecture = {
        "modality": "text->text",
        "input_modalities": ["text"],
        "output_modalities": ["text"],
        "tokenizer": "",
        "instruct_type": None,
    }
    db.execute(
        "insert or ignore into models (id, upstream_provider_id, name, created, description, context_length,"
        " architecture, pricing, enabled) values (?, ?, ?, 0, ?, ?, ?, ?, 1)",
        (
            MODEL["id"],
            provider_id,
            MODEL["name"],
            f"{MODEL['name']} via NEAR AI Cloud",
            MODEL["context_length"],
            json.dumps(architecture),
            json.dumps(MODEL["pricing"]),
        ),
    )
    db.commit()
    print(f"provider near-ai (id {provider_id}) with {MODEL['id']}")


def key(db: sqlite3.Connection, msat: int) -> None:
    hex_key = secrets.token_hex(32)
    db.execute(
        "insert into api_keys (hashed_key, balance, total_spent, total_requests, reserved_balance)"
        " values (?, ?, 0, 0, 0)",
        (hex_key, msat),
    )
    db.commit()
    print(f"sk-{hex_key}")


def balance(db: sqlite3.Connection, credential: str) -> None:
    row = db.execute(
        "select balance, reserved_balance, total_spent, total_requests from api_keys where hashed_key = ?",
        (credential.removeprefix("sk-"),),
    ).fetchone()
    if row is None:
        sys.exit("unknown credential")
    print(json.dumps(dict(zip(("balance_msat", "reserved_msat", "total_spent_msat", "total_requests"), row))))


def main() -> None:
    args = sys.argv[1:]
    db = sqlite3.connect(DB)
    if args[:1] == ["provider"]:
        provider(db)
    elif args[:1] == ["key"]:
        key(db, int(args[1]) if len(args) > 1 else 100_000_000)
    elif args[:1] == ["balance"] and len(args) == 2:
        balance(db, args[1])
    else:
        sys.exit(__doc__)


if __name__ == "__main__":
    main()
