"use strict";
/* Unit tests for the matchmaking rules. Run with: npm test (in server/). */
const test = require("node:test");
const assert = require("node:assert/strict");
const { Matchmaker, PROTOCOL } = require("../src/matchmaker");

function setup(options = {}) {
    let clock = 0, ids = 0, seeds = 100;
    const mm = new Matchmaker({ now: () => clock, randomId: () => `id${++ids}`, randomSeed: () => seeds++, matchTimeoutMs: 1000, ...options });
    const client = () => {
        const c = { sent: [], closed: null, send(m) { this.sent.push(m); }, close(code, reason) { this.closed = { code, reason }; } };
        mm.connect(c);
        return c;
    };
    const hello = (build = "b1") => { const c = client(); mm.receive(c, { type: "hello", protocol: PROTOCOL, build }); return c; };
    const last = (c) => c.sent[c.sent.length - 1];
    return { mm, client, hello, last, advance: (ms) => { clock += ms; } };
}

test("hello is answered with welcome, ids and ICE servers", () => {
    const { hello, last } = setup({ iceServers: [{ urls: "stun:example.org" }] });
    const a = hello();
    assert.deepEqual(last(a), { type: "welcome", id: "id1", protocol: PROTOCOL, online: 1, searching: 0, iceServers: [{ urls: "stun:example.org" }] });
});

test("a different protocol is refused and closed", () => {
    const { mm, client, last } = setup();
    const a = client();
    mm.receive(a, { type: "hello", protocol: PROTOCOL + 1 });
    assert.equal(last(a).reason, "protocol");
    assert.equal(a.closed.code, 1008);
});

test("messages before hello are unexpected", () => {
    const { mm, client, last } = setup();
    const a = client();
    mm.receive(a, { type: "search" });
    assert.deepEqual(last(a), { type: "error", reason: "unexpected", got: "search", state: "new" });
});

test("two searching clients of one build are matched: the first is host, both get the same seed", () => {
    const { mm, hello, last } = setup();
    const a = hello(), b = hello();
    mm.receive(a, { type: "search" });
    assert.equal(last(a).type, "searching");
    mm.receive(b, { type: "search" });
    assert.deepEqual(last(a), { type: "matched", matchId: "id3", role: "host", opponent: b.id, seed: 100 });
    assert.deepEqual(last(b), { type: "matched", matchId: "id3", role: "guest", opponent: a.id, seed: 100 });
    assert.deepEqual(mm.stats(), { online: 2, searching: 0, matches: 1 });
});

test("clients of different builds are not matched", () => {
    const { mm, hello, last } = setup();
    const a = hello("b1"), b = hello("b2");
    mm.receive(a, { type: "search" });
    mm.receive(b, { type: "search" });
    assert.equal(last(a).type, "searching");
    assert.equal(last(b).type, "searching");
    assert.equal(mm.stats().searching, 2);
});

test("cancel leaves the queue", () => {
    const { mm, hello, last } = setup();
    const a = hello(), b = hello();
    mm.receive(a, { type: "search" });
    mm.receive(a, { type: "cancel" });
    assert.equal(last(a).type, "cancelled");
    mm.receive(b, { type: "search" });
    assert.equal(last(b).type, "searching");
});

test("signals relay to the opponent only while matched", () => {
    const { mm, hello, last } = setup();
    const a = hello(), b = hello();
    mm.receive(a, { type: "signal", data: "x" });
    assert.equal(last(a).reason, "unexpected");
    mm.receive(a, { type: "search" });
    mm.receive(b, { type: "search" });
    mm.receive(a, { type: "signal", data: { sdp: "offer" } });
    assert.deepEqual(last(b), { type: "signal", data: { sdp: "offer" } });
    mm.receive(b, { type: "signal", data: { sdp: "answer" } });
    assert.deepEqual(last(a), { type: "signal", data: { sdp: "answer" } });
});

test("the match ends when both peers send done; both are idle and can search again", () => {
    const { mm, hello, last } = setup();
    const a = hello(), b = hello();
    mm.receive(a, { type: "search" });
    mm.receive(b, { type: "search" });
    mm.receive(a, { type: "done" });
    assert.equal(mm.stats().matches, 1);
    mm.receive(b, { type: "done" });
    assert.equal(last(a).type, "matchEnded");
    assert.equal(last(b).type, "matchEnded");
    assert.equal(mm.stats().matches, 0);
    mm.receive(a, { type: "search" });
    assert.equal(last(a).type, "searching");
});

test("leave and disconnect tell the opponent", () => {
    const { mm, hello, last } = setup();
    const a = hello(), b = hello(), c = hello(), d = hello();
    mm.receive(a, { type: "search" });
    mm.receive(b, { type: "search" });
    mm.receive(a, { type: "leave" });
    assert.equal(last(a).type, "matchEnded");
    assert.equal(last(b).type, "peerLeft");
    mm.receive(c, { type: "search" });
    mm.receive(d, { type: "search" });
    mm.disconnect(c);
    assert.equal(last(d).type, "peerLeft");
    assert.deepEqual(mm.stats(), { online: 3, searching: 0, matches: 0 });
});

test("a disconnect while searching leaves the queue", () => {
    const { mm, hello, last } = setup();
    const a = hello(), b = hello();
    mm.receive(a, { type: "search" });
    mm.disconnect(a);
    mm.receive(b, { type: "search" });
    assert.equal(last(b).type, "searching");
});

test("an unfinished match fails at the timeout", () => {
    const { mm, hello, last, advance } = setup();
    const a = hello(), b = hello();
    mm.receive(a, { type: "search" });
    mm.receive(b, { type: "search" });
    advance(999);
    mm.tick();
    assert.equal(mm.stats().matches, 1);
    advance(1);
    mm.tick();
    assert.deepEqual(a.sent.find((m) => m.type === "matchFailed"), { type: "matchFailed", reason: "timeout" });
    assert.deepEqual(b.sent.find((m) => m.type === "matchFailed"), { type: "matchFailed", reason: "timeout" });
    assert.equal(mm.stats().matches, 0);
});

test("tick sends the count to welcomed clients only when it changes", () => {
    const { mm, client, hello } = setup();
    const a = hello(), lurker = client();
    mm.tick();
    mm.tick();
    assert.deepEqual(a.sent.filter((m) => m.type === "count"), [{ type: "count", online: 1, searching: 0 }]);
    mm.receive(a, { type: "search" });
    mm.tick();
    assert.deepEqual(a.sent.filter((m) => m.type === "count").pop(), { type: "count", online: 1, searching: 1 });
    assert.equal(lurker.sent.length, 0);
});
