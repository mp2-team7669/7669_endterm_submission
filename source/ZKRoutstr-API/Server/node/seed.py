"""The node's NEAR provider row and its two models, as router-server/seed.py writes them (idempotent).

  python3 node/seed.py <path to node.db>

The node has no sk- credentials here: zkAPI sessions need none (a test sk- key can still be added with
router-server/seed.py's `key` command against the same database).

@pipeline zkapi-payment
"""

import json
import sqlite3
import sys

NEAR_BASE_URL = "https://cloud-api.near.ai/v1"
# As NEAR's public /v1/models listed them (USD per token): GLM on 2026-11-27, Qwen on 2026-11-30 (the teammate's E2EE
# node's seed.py). Both are attested and serve E2EE. zkAPI sessions bill at the gwei peg, not these prices.
MODELS = [
    {
        "id": "z-ai/glm-5.3-flash",
        "name": "GLM 5.3 Flash",
        "context_length": 1048576,
        "pricing": {"prompt": 0.00000008, "completion": 0.0000005},
    },
    {
        "id": "Qwen/Qwen3.6-35B-A3B-FP8",
        "name": "Qwen 3.6 35B A3B FP8",
        "context_length": 262144,
        "pricing": {"prompt": 0.00000017, "completion": 0.0000011},
    },
]
ARCHITECTURE = {
    "modality": "text->text",
    "input_modalities": ["text"],
    "output_modalities": ["text"],
    "tokenizer": "",
    "instruct_type": None,
}


def main(path: str) -> None:
    db = sqlite3.connect(path)
    # No API key on the row: only the sidecar holds the NEAR key, so the node's plain proxy path, which would see
    # the prompt, cannot reach NEAR.
    row = db.execute("select id from upstream_providers where base_url = ?", (NEAR_BASE_URL,)).fetchone()
    if row is None:
        provider_id = db.execute(
            "insert into upstream_providers (slug, provider_type, base_url, api_key, enabled, provider_fee)"
            " values ('near-ai', 'custom', ?, '', 1, 1.0)",
            (NEAR_BASE_URL,),
        ).lastrowid
    else:
        provider_id = row[0]
    for model in MODELS:
        db.execute(
            "insert or ignore into models (id, upstream_provider_id, name, created, description, context_length,"
            " architecture, pricing, enabled) values (?, ?, ?, 0, ?, ?, ?, ?, 1)",
            (
                model["id"],
                provider_id,
                model["name"],
                f"{model['name']} via NEAR AI Cloud",
                model["context_length"],
                json.dumps(ARCHITECTURE),
                json.dumps(model["pricing"]),
            ),
        )
    db.commit()
    print(f"provider near-ai (id {provider_id}) with {', '.join(m['id'] for m in MODELS)}")

if __name__ == "__main__":
    main(sys.argv[1])
