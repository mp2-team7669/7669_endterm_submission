// @pipeline zkapi-payment
// The one public port (8080; cloudflared points at it), node:http only. Exactly the routes below are forwarded;
// everything else is 404, including serverd's /v2/routstr/sessions and /v2/openrouter/leases, its settle listener
// (another port), the sidecar, /metrics and the challenger's status. WebSocket upgrades pass through on the node's
// two socket routes. Nothing is logged per request: the node's /zk URLs carry a zk_token, and Authorization and
// request bodies are never ours to keep. It listens on 127.0.0.1 only: what reaches it is cloudflared (whose
// cf-connecting-ip is the address Cloudflare's edge saw, overwriting any the client sent) or a process on this
// computer, so the node may trust that header from 127.0.0.1 for its per-address limits.
//
//   node gateway/gateway.mjs [listen-port]
import http from 'node:http';
import net from 'node:net';

const NODE = 7040;
const SERVERD = 7010;
const INDEXER = 7020;
const PORT = Number(process.argv[2] ?? 8080);

// [method, path pattern, upstream port, websocket]
const ROUTES = [
    ['GET', /^\/v1\/confidential\/offer$/, NODE, false],
    ['GET', /^\/v1\/models$/, NODE, false],
    ['GET', /^\/v1\/confidential\/ws$/, NODE, true],
    ['GET', /^\/v1\/confidential\/zk$/, NODE, true],
    // NEAR's reply signatures (protocol v1 section 5): the node checks the sid and calls sigproxy.
    ['GET', /^\/v1\/confidential\/signature\/[A-Za-z0-9_.:-]{1,128}$/, NODE, false],
    ['GET', /^\/health$/, SERVERD, false],
    ['GET', /^\/v1\/attestation$/, SERVERD, false],
    ['POST', /^\/v2\/withdraw\/clearance$/, SERVERD, false],
    ['GET', /^\/v2\/requests\/[0-9A-Za-z._-]{1,128}$/, SERVERD, false],
    ['GET', /^\/v2\/nullifiers\/0x[0-9a-fA-F]{1,64}(\/evidence)?$/, SERVERD, false],
    ['GET', /^\/v1\/tree\/root$/, INDEXER, false],
    ['GET', /^\/v1\/tree\/snapshot$/, INDEXER, false],
];
const MAX_BODY = 1 << 20;

function route(req, websocket) {
    const path = (req.url ?? '').split('?')[0];
    const found = ROUTES.find(([method, pattern, , ws]) => method === req.method && pattern.test(path) && ws === websocket);
    return found?.[2];
}

const server = http.createServer((req, res) => {
    const port = route(req, false);
    if (port === undefined || Number(req.headers['content-length'] ?? 0) > MAX_BODY) {
        res.writeHead(404, { 'content-type': 'application/json' }).end('{"status":"not_found"}');
        return;
    }
    const upstream = http.request({ host: '127.0.0.1', port, method: req.method, path: req.url, headers: req.headers }, answer => {
        res.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(res);
    });
    upstream.on('error', () => {
        if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
        res.end('{"status":"upstream_unavailable"}');
    });
    let size = 0;
    req.on('data', chunk => {
        size += chunk.length;
        if (size > MAX_BODY) req.destroy();
    });
    req.pipe(upstream);
});

// A WebSocket: replay the client's upgrade request to the node, then splice the two sockets.
server.on('upgrade', (req, socket, head) => {
    const port = route(req, true);
    if (port === undefined) {
        socket.end('HTTP/1.1 404 Not Found\r\nconnection: close\r\n\r\n');
        return;
    }
    const upstream = net.connect(port, '127.0.0.1', () => {
        const lines = [`${req.method} ${req.url} HTTP/1.1`];
        for (let i = 0; i < req.rawHeaders.length; i += 2) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
        upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
        if (head.length) upstream.write(head);
        socket.pipe(upstream).pipe(socket);
    });
    const close = () => {
        socket.destroy();
        upstream.destroy();
    };
    upstream.on('error', close);
    socket.on('error', close);
    upstream.on('close', close);
    socket.on('close', close);
});

// GATEWAY_HOST: 0.0.0.0 in the Docker image only, where the published port arrives on the container's interface.
const HOST = process.env.GATEWAY_HOST ?? '127.0.0.1';
server.listen(PORT, HOST, () => console.log(`gateway listening on ${HOST}:${PORT}`));
