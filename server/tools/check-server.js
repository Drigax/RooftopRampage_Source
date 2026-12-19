#!/usr/bin/env node
"use strict";
/*
 * Checks a running matchmaking server end to end: GET /health, then two clients say hello, search, get matched with
 * opposite roles and one seed, relay a signal each way, send done and get matchEnded. The clients use a build string
 * no game uses, so they never match a real player. Sends Origin https://drigax.github.io, as the game page does.
 *
 * Usage: node server/tools/check-server.js [URL=wss://rrmm.nicklowbar.com/]
 *        node server/tools/check-server.js ws://127.0.0.1:8080/
 *
 * Exits 1 on a failed check. Needs Node 22 or later (built-in WebSocket).
 */
const { connect } = require("./client");

const url = process.argv[2] || "wss://rrmm.nicklowbar.com/";
const healthUrl = url.replace(/^ws/, "http").replace(/\/?$/, "/health");
const build = `check-${process.pid}-${Date.now()}`;
const failures = [];
const check = (ok, message) => { console.log(`${message}: ${ok ? "ok" : "FAILED"}`); if (!ok) failures.push(message); };

(async () => {
    try {
        const health = await (await fetch(healthUrl)).json();
        check(health.ok === true, `${healthUrl} reports ok (${JSON.stringify(health)})`);
        const headers = { headers: { Origin: "https://drigax.github.io" } };
        const a = await connect(url, headers), b = await connect(url, headers);
        for (const c of [a, b]) c.send({ type: "hello", protocol: 1, build });
        const [wa] = await Promise.all([a.next("welcome"), b.next("welcome")]);
        check(Array.isArray(wa.iceServers), `welcome with ICE servers (${JSON.stringify(wa.iceServers)}), ${wa.online} online`);
        a.send({ type: "search" });
        await a.next("searching");
        b.send({ type: "search" });
        const [ma, mb] = await Promise.all([a.next("matched"), b.next("matched")]);
        check(ma.role === "host" && mb.role === "guest" && ma.seed === mb.seed && ma.matchId === mb.matchId, "matched: host and guest, one seed");
        a.send({ type: "signal", data: { probe: "offer" } });
        b.send({ type: "signal", data: { probe: "answer" } });
        const [sb, sa] = await Promise.all([b.next("signal"), a.next("signal")]);
        check(sb.data.probe === "offer" && sa.data.probe === "answer", "signals relayed both ways");
        a.send({ type: "done" });
        b.send({ type: "done" });
        await Promise.all([a.next("matchEnded"), b.next("matchEnded")]);
        check(true, "both done ends the match");
        a.close();
        b.close();
    } catch (e) {
        failures.push(e.message);
    }
    if (failures.length) {
        console.log("FAIL");
        failures.forEach((f) => console.log(`  ${f}`));
        process.exit(1);
    }
    console.log("PASS");
    process.exit(0);
})();
