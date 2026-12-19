"use strict";
/*
 * Rooftop Rampage matchmaking and signalling server: a WebSocket endpoint at / for the protocol in matchmaker.js, and
 * GET /health returning {ok, online, searching, matches}. Runs behind the SWAG reverse proxy, which terminates TLS.
 *
 * Environment:
 *   PORT                  Listening port (default 8080)
 *   ALLOWED_ORIGINS       Comma-separated page origins allowed to connect (default https://drigax.github.io).
 *                         Any http://localhost or http://127.0.0.1 origin is also allowed. A connection with no Origin
 *                         header (not a browser) is allowed
 *   ICE_SERVERS           JSON array of RTCIceServer objects sent to clients in welcome (default [])
 *   MATCH_TIMEOUT_MS      A match whose peers have not both sent done by then fails (default 60000)
 *   MAX_CONNECTIONS_PER_IP  (default 8)
 *   TRUST_PROXY           When 1, the client address is the proxy's X-Real-IP header (default 0)
 *
 * Limits per connection: messages up to 16 KiB, at most 40 messages in a burst refilled at 20 a second (more closes
 * the connection with 1008), and a ping every 20 s; a connection that misses a pong is closed.
 */
const http = require("http");
const { WebSocketServer } = require("ws");
const { Matchmaker } = require("./matchmaker");

const MAX_MESSAGE_BYTES = 16 * 1024;
const BURST = 40, REFILL_PER_SECOND = 20;
const PING_INTERVAL_MS = 20000;

function originAllowed(origin, allowed) {
    if (!origin) return true;
    if (allowed.includes(origin)) return true;
    return /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
}

/* Starts the server and resolves to {server, matchmaker, close()}. CONFIG overrides the environment's values. */
function start(config = {}) {
    const env = process.env;
    const port = config.port ?? Number(env.PORT || 8080);
    const allowedOrigins = config.allowedOrigins ?? (env.ALLOWED_ORIGINS || "https://drigax.github.io").split(",").map((s) => s.trim()).filter(Boolean);
    const maxPerIp = config.maxPerIp ?? Number(env.MAX_CONNECTIONS_PER_IP || 8);
    const trustProxy = config.trustProxy ?? env.TRUST_PROXY === "1";
    const matchmaker = new Matchmaker({
        iceServers: config.iceServers ?? JSON.parse(env.ICE_SERVERS || "[]"),
        matchTimeoutMs: config.matchTimeoutMs ?? Number(env.MATCH_TIMEOUT_MS || 60000)
    });
    const perIp = new Map();

    const server = http.createServer((req, res) => {
        if (req.method === "GET" && req.url === "/health") {
            res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
            res.end(JSON.stringify({ ok: true, ...matchmaker.stats() }));
            return;
        }
        res.writeHead(404, { "Content-Type": "text/plain" }).end("not found\n");
    });

    const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES });
    server.on("upgrade", (req, socket, head) => {
        const ip = (trustProxy && req.headers["x-real-ip"]) || req.socket.remoteAddress;
        if (!originAllowed(req.headers.origin, allowedOrigins)) {
            socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
            return;
        }
        if ((perIp.get(ip) || 0) >= maxPerIp) {
            socket.end("HTTP/1.1 429 Too Many Requests\r\n\r\n");
            return;
        }
        wss.handleUpgrade(req, socket, head, (ws) => {
            perIp.set(ip, (perIp.get(ip) || 0) + 1);
            serve(ws, ip);
        });
    });

    function serve(ws, ip) {
        let tokens = BURST, last = Date.now();
        ws.alive = true;
        const client = {
            send: (message) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message)); },
            close: (code, reason) => ws.close(code, reason)
        };
        matchmaker.connect(client);
        ws.on("pong", () => { ws.alive = true; });
        ws.on("message", (raw, isBinary) => {
            const now = Date.now();
            tokens = Math.min(BURST, tokens + ((now - last) / 1000) * REFILL_PER_SECOND);
            last = now;
            if (--tokens < 0) {
                ws.close(1008, "rate");
                return;
            }
            let message;
            try {
                message = isBinary ? null : JSON.parse(raw.toString());
            } catch (e) {
                message = null;
            }
            if (!message || typeof message !== "object") {
                client.send({ type: "error", reason: "bad-message" });
                return;
            }
            matchmaker.receive(client, message);
        });
        ws.on("close", () => {
            matchmaker.disconnect(client);
            const count = (perIp.get(ip) || 1) - 1;
            if (count > 0) perIp.set(ip, count); else perIp.delete(ip);
        });
        ws.on("error", () => { /* The close event follows. */ });
    }

    const ticker = setInterval(() => matchmaker.tick(), 1000);
    const pinger = setInterval(() => {
        for (const ws of wss.clients) {
            if (!ws.alive) { ws.terminate(); continue; }
            ws.alive = false;
            ws.ping();
        }
    }, PING_INTERVAL_MS);

    return new Promise((resolve) => {
        server.listen(port, () => {
            resolve({
                server, matchmaker,
                port: server.address().port,
                close: () => new Promise((done) => {
                    clearInterval(ticker);
                    clearInterval(pinger);
                    for (const ws of wss.clients) ws.terminate();
                    server.close(() => done());
                })
            });
        });
    });
}

if (require.main === module) {
    start().then(({ port }) => console.log(`matchmaking server listening on ${port}`));
    const stop = () => process.exit(0);
    process.on("SIGTERM", stop);
    process.on("SIGINT", stop);
}

module.exports = { start, originAllowed };
