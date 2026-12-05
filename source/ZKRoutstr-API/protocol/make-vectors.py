# @pipeline zkapi-payment
"""Writes protocol/vectors/{settlement,connection,payload}.json from the node's own code
(Server/routstr-core/routstr/zkapi_payment.py), so the vectors are what the server does, not a re-implementation.
Run with the node's environment, from ZKRoutstr-API/:

    Server/routstr-core/.venv/bin/python protocol/make-vectors.py

settlement.json: one request's charge from its usage frame (protocol v1 section 6).
connection.json: requests on one connection -> admitted or refused, each charge, the connection's charge.
payload.json: session payloads the node accepts or refuses at setup (serverd also refuses unknown fields:
              crates/zkapi-serverd/src/processor_routstr_tests.rs).
"""

import hashlib
import json
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT.parent / "Server" / "routstr-core"))
os.environ.setdefault("ZKAPI_SERVERD_URL", "http://127.0.0.1:1")
os.environ.setdefault("ZKAPI_SETTLE_URL", "http://127.0.0.1:2")
for name, value in (("ZKAPI_GWEI_PER_1K_IN", "30"), ("ZKAPI_GWEI_PER_1K_OUT", "170"), ("ZKAPI_SESSION_FEE_GWEI", "50")):
    os.environ[name] = value

import routstr.zkapi_payment as zk  # noqa: E402
from routstr.confidential import BillingError  # noqa: E402

PEG = zk.Peg.from_env()
MODEL = "glm-5.3-flash"
CONTEXTS = {MODEL: 1_048_576, "qwen3.6-35b-a3b-fp8": 262_144}
MARGIN = 16
TERMS = {
    "peg": PEG.as_json(),
    "context_lengths": CONTEXTS,
    "reserve_margin_tokens": MARGIN,
    "prompt_margin_tokens": zk.PROMPT_MARGIN_TOKENS,
}


def session(budget: int) -> zk.ZkSession:
    return zk.ZkSession(
        request={},
        client_request_id="00" * 32,
        payload_hash="0x0",
        nullifier="00" * 32,
        bound=budget,
        peg=PEG,
        context_lengths=CONTEXTS,
        margin=MARGIN,
    )


def chat(model: str, max_tokens: int, body_len: int) -> dict:
    return {"kind": "chat", "model": model, "max_tokens": max_tokens, "body_len": body_len}


def usage(p: int, c: int) -> dict:
    return {"usage": {"prompt_tokens": p, "completion_tokens": c}}


SETTLEMENT = [
    ("usage, rounded up", usage(27, 91), True),
    ("usage at max_tokens", usage(22, 600), True),
    ("exact thousand", usage(1000, 0), True),
    ("zero usage", usage(0, 0), True),
    ("cached tokens bill at the input rate", {"usage": {"prompt_tokens": 100, "completion_tokens": 10, "prompt_tokens_details": {"cached_tokens": 60}}}, True),
    ("usage above the request's worst case", usage(10_000_000, 0), True),
    ("usage without counts", {"usage": {}}, True),
    ("provider refusal 429", {"error_status": 429}, True),
    ("provider 4xx after release", {"error_status": 400}, True),
    ("provider 500 after release", {"error_status": 500}, True),
    ("provider 500 before release", {"error_status": 500}, False),
    ("stream reset frame", {"refused": "rst_stream"}, True),
    ("flat (image) settlement on a chat connection", {"flat": True}, True),
]

CONNECTIONS = [
    ("no request", 100_000, []),
    ("two requests", 100_000, [(chat(MODEL, 2000, 2_400), usage(27, 91), True), (chat(MODEL, 2000, 3_100), usage(23, 519), True)]),
    ("a refused request costs nothing but the fee", 100_000, [(chat(MODEL, 2000, 2_000), {"error_status": 429}, True)]),
    ("a large body on the 1M-token model", 100_000, [(chat(MODEL, 4096, 400_000), usage(90_000, 4000), True)]),
    ("the budget runs out: the third request is refused", 1_100, [(chat(MODEL, 2000, 20_480), usage(1000, 100), True)] * 3),
    ("a model without a signed context is refused", 100_000, [(chat("other/model", 100, 100), usage(1, 1), True)]),
]


def main() -> None:
    out = ROOT / "vectors"
    out.mkdir(exist_ok=True)

    cases = []
    for name, frame, released in SETTLEMENT:
        s = session(100_000)
        zk.zk_billing(s, chat(MODEL, 2000, 2_000), MODEL)
        worst = s.in_flight
        cases.append({"name": name, "request": chat(MODEL, 2000, 2_000), "worst_case_gwei": worst,
                      "usage_frame": frame, "released": released, "charge_gwei": zk.request_charge(s, frame, released)})
    write(out / "settlement.json", {"protocol": zk.PROTOCOL, "terms": TERMS, "source": "zkapi_payment.zk_billing, request_charge", "cases": cases})

    connections = []
    for name, budget, requests in CONNECTIONS:
        s = session(budget)
        steps = []
        for msg, frame, released in requests:
            try:
                zk.zk_billing(s, msg, str(msg["model"]))
            except BillingError as refused:
                steps.append({"request": msg, "admitted": False, "status": refused.status})
                continue
            worst = s.in_flight
            charge = zk.request_charge(s, frame, released)
            s.record(charge)
            steps.append({"request": msg, "admitted": True, "worst_case_gwei": worst, "usage_frame": frame,
                          "released": released, "charge_gwei": s.charges[-1], "spent_gwei": s.spent})
        outcome, charge = s.connection_charge()
        connections.append({"name": name, "budget_gwei": budget, "requests": steps, "outcome": outcome, "charge_gwei": charge})
    write(out / "connection.json", {"protocol": zk.PROTOCOL, "terms": TERMS, "source": "zkapi_payment.ZkSession, zk_billing, request_charge", "cases": connections})

    node = "ab" * 32
    nonce = "cd" * 32
    offer_sig = "an-offer-signature"
    zk.node_pubkey_hex = lambda: node  # the node's key, for the parse only
    backend = zk.ZkApiBackend()
    good = {"mode": zk.SESSION_MODE, "version": 1, "node_pubkey": node,
            "offer_sig_hash": hashlib.sha256(offer_sig.encode()).hexdigest(), "nonce_c": nonce}
    payloads = []
    for name, payload, request_id in [
        ("accepted", good, nonce),
        ("another node key", {**good, "node_pubkey": "ef" * 32}, nonce),
        ("another offer", {**good, "offer_sig_hash": "00" * 32}, nonce),
        ("another nonce", {**good, "nonce_c": "ef" * 32}, nonce),
        ("client_request_id is not nonce_c", good, "ef" * 32),
        ("another mode", {**good, "mode": "openrouter_ephemeral_lease"}, nonce),
        ("another version", {**good, "version": 2}, nonce),
    ]:
        auth = json.dumps({"client_request_id": request_id, "payload": json.dumps(payload)})
        try:
            backend._parse(auth, offer_sig, nonce)
            verdict = "accepted"
        except BillingError as refused:
            verdict = f"refused {refused.status}"
        payloads.append({"name": name, "payload": payload, "client_request_id": request_id, "verdict": verdict})
    write(out / "payload.json", {"protocol": zk.PROTOCOL, "node_pubkey": node, "offer_sig": offer_sig, "nonce_c": nonce,
                                 "source": "zkapi_payment.ZkApiBackend._parse (serverd additionally refuses unknown fields)",
                                 "cases": payloads})


def write(path: Path, doc: dict) -> None:
    path.write_text(json.dumps(doc, indent=2) + "\n")
    print(f"{len(doc['cases'])} cases -> {path.name}")


if __name__ == "__main__":
    main()
