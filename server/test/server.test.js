"use strict";
/* Integration tests: the server on a free local port, with clients on Node's built-in WebSocket. Run with: npm test. */
const test = require("node:test");
const assert = require("node:assert/strict");
const { start, originAllowed } = require("../src/server");
const { connect } = require("../tools/client");

test("origins: the allowed list, localhost, and no Origin header pass; others do not", () => {
    const allowed = ["https://drigax.github.io"];
    assert.ok(originAllowed("https://drigax.github.io", allowed));
    assert.ok(originAllowed("http://localhost:3000", allowed));
    assert.ok(originAllowed("http://127.0.0.1:8080", allowed));
    assert.ok(originAllowed(undefined, allowed));
    assert.ok(!originAllowed("https://evil.example", allowed));
    assert.ok(!originAllowed("http://localhost.evil.example", allowed));
});

test("two clients search, match, exchange signals and finish", async () => {
    const srv = await start({ port: 0, iceServers: [{ urls: "stun:example.org" }] });
    const url = `ws://127.0.0.1:${srv.port}/`;
    try {
        const a = await connect(url), b = await connect(url);
        a.send({ type: "hello", protocol: 1, build: "test" });
        assert.deepEqual((await a.next("welcome")).iceServers, [{ urls: "stun:example.org" }]);
        b.send({ type: "hello", protocol: 1, build: "test" });
        await b.next("welcome");
        a.send({ type: "search" });
        await a.next("searching");
        b.send({ type: "search" });
        const [ma, mb] = await Promise.all([a.next("matched"), b.next("matched")]);
        assert.equal(ma.role, "host");
        assert.equal(mb.role, "guest");
        assert.equal(ma.seed, mb.seed);
        a.send({ type: "signal", data: { sdp: "offer" } });
        assert.deepEqual((await b.next("signal")).data, { sdp: "offer" });
        a.send({ type: "done" });
        b.send({ type: "done" });
        await Promise.all([a.next("matchEnded"), b.next("matchEnded")]);
        const health = await (await fetch(`http://127.0.0.1:${srv.port}/health`)).json();
        assert.deepEqual(health, { ok: true, online: 2, searching: 0, matches: 0 });
        a.close();
        b.close();
    } finally {
        await srv.close();
    }
});

test("closing a matched client tells the opponent", async () => {
    const srv = await start({ port: 0 });
    const url = `ws://127.0.0.1:${srv.port}/`;
    try {
        const a = await connect(url), b = await connect(url);
        for (const c of [a, b]) { c.send({ type: "hello", protocol: 1, build: "test" }); await c.next("welcome"); c.send({ type: "search" }); }
        await Promise.all([a.next("matched"), b.next("matched")]);
        a.close();
        await b.next("peerLeft");
        b.close();
    } finally {
        await srv.close();
    }
});

test("a bad message is answered with an error; a flood closes the connection", async () => {
    const srv = await start({ port: 0 });
    const url = `ws://127.0.0.1:${srv.port}/`;
    try {
        const a = await connect(url);
        a.ws.send("not json");
        assert.equal((await a.next("error")).reason, "bad-message");
        for (let i = 0; i < 100; i++) a.send({ type: "cancel" });
        const code = await a.closed;
        assert.equal(code, 1008);
    } finally {
        await srv.close();
    }
});

test("connections per address are capped", async () => {
    const srv = await start({ port: 0, maxPerIp: 2 });
    const url = `ws://127.0.0.1:${srv.port}/`;
    try {
        const a = await connect(url), b = await connect(url);
        await assert.rejects(connect(url));
        a.close();
        b.close();
    } finally {
        await srv.close();
    }
});
