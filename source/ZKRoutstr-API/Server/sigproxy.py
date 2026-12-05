"""The node's way to NEAR's reply signatures, inside the container (loopback only).

  GET /v1/signature/{chat_id}?model=<id>&signing_algo=ed25519   (Authorization: Bearer $CU_SIDECAR_TOKEN)

Fetches NEAR's `GET https://cloud-api.near.ai/v1/signature/{chat_id}?model=<id>&signing_algo=ed25519` with the NEAR
key and returns NEAR's status and body unchanged. It holds the key so the node never does (the node's plain proxy
path must not reach NEAR); it serves this one path and nothing else. The body is hashes and a signature, no content.
The node retries a 404 and rate-limits per client (routstr-core patch, `confidential_signature`).

@pipeline zkapi-payment (from the teammate's routstr-e2ee-server, with redirects refused)
"""

import hmac
import os
import re
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

NEAR = "https://cloud-api.near.ai/v1/signature/"
LISTEN = ("127.0.0.1", 7445)
CHAT_ID = re.compile(r"[A-Za-z0-9_.:-]{1,128}")
MODEL = re.compile(r"[A-Za-z0-9_./:-]{1,128}")
KEY = os.environ.pop("NEARAI_API_KEY")
TOKEN = os.environ.pop("CU_SIDECAR_TOKEN").encode()


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """A redirect would carry the NEAR key to wherever NEAR's answer points: refuse it (returned as NEAR's 3xx)."""

    def redirect_request(self, *args: object, **kwargs: object) -> None:
        return None


OPENER = urllib.request.build_opener(_NoRedirect)


class Handler(BaseHTTPRequestHandler):
    def do_GET(self) -> None:
        auth = self.headers.get("authorization", "").encode()
        if not hmac.compare_digest(auth, b"Bearer " + TOKEN):
            return self.reply(401, b'{"error":"unauthorized"}')
        url = urllib.parse.urlsplit(self.path)
        chat_id = url.path.removeprefix("/v1/signature/")
        q = urllib.parse.parse_qs(url.query)
        model, algo = q.get("model", [""]), q.get("signing_algo", [""])
        if (
            not url.path.startswith("/v1/signature/")
            or not CHAT_ID.fullmatch(chat_id)
            or len(model) != 1
            or not MODEL.fullmatch(model[0])
            or algo != ["ed25519"]
            or set(q) != {"model", "signing_algo"}
        ):
            return self.reply(400, b'{"error":"bad signature request"}')
        query = urllib.parse.urlencode({"model": model[0], "signing_algo": "ed25519"})
        req = urllib.request.Request(f"{NEAR}{chat_id}?{query}", headers={"Authorization": f"Bearer {KEY}"})
        try:
            with OPENER.open(req, timeout=10) as r:
                self.reply(r.status, r.read(64 * 1024))
        except urllib.error.HTTPError as e:
            self.reply(e.code, e.read(64 * 1024))
        except OSError as e:
            self.reply(502, f'{{"error":"NEAR unreachable: {type(e).__name__}"}}'.encode())

    def reply(self, status: int, body: bytes) -> None:
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt: str, *args: object) -> None:
        # One line per request: the status only (no chat id, model or header).
        if len(args) >= 2:
            print(f"sigproxy: {args[1]}", flush=True)


if __name__ == "__main__":
    ThreadingHTTPServer(LISTEN, Handler).serve_forever()
