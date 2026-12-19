"use strict";
/*
 * Matchmaking and WebRTC signalling rules, with no network code: server.js feeds it parsed messages and connection
 * events, and it answers through each client's send(). The protocol is JSON messages with a "type" field.
 *
 * Client to server:
 *   hello  {protocol, build}  First message. A different protocol number is refused and the connection closed.
 *   search                    Joins the queue for the client's build. Two searching clients of one build are matched.
 *   cancel                    Leaves the queue.
 *   signal {data}             While matched: relays data (WebRTC offer, answer or ICE candidate) to the opponent.
 *   done                      While matched: this peer is connected. The match ends once both peers send it.
 *   leave                     While matched: ends the match; the opponent gets peerLeft.
 *
 * Server to client:
 *   welcome {id, protocol, online, searching, iceServers}
 *   searching, cancelled
 *   matched {matchId, role, opponent, seed}  role "host" (player 1, waited longest) or "guest"; seed is the session seed
 *   signal {data}, peerLeft, matchEnded, matchFailed {reason: "timeout"}
 *   count {online, searching}                Sent by tick() to every welcomed client when either number changes
 *   error {reason, ...}                       "protocol" (then closed), "unexpected" for a message the state does not allow
 *
 * Client states: new (before hello), idle, searching, matched.
 */

const PROTOCOL = 1;

class Matchmaker {
    /* OPTIONS: iceServers (sent in welcome), matchTimeoutMs (a match not finished in this time fails), now (clock),
       randomSeed (returns a uint32 session seed), randomId (returns a short id string). */
    constructor(options = {}) {
        this.iceServers = options.iceServers || [];
        this.matchTimeoutMs = options.matchTimeoutMs || 60000;
        this.now = options.now || Date.now;
        this.randomSeed = options.randomSeed || (() => require("crypto").randomInt(0, 2 ** 32));
        this.randomId = options.randomId || (() => require("crypto").randomBytes(6).toString("base64url"));
        this.clients = new Set();
        this.queues = new Map();
        this.matches = new Map();
        this.lastCount = null;
    }

    /* Registers CLIENT, an object with send(message) and close(code, reason). */
    connect(client) {
        client.state = "new";
        client.id = this.randomId();
        this.clients.add(client);
    }

    disconnect(client) {
        if (!this.clients.delete(client)) {
            return;
        }
        if (client.state === "searching") {
            this._dequeue(client);
        } else if (client.state === "matched") {
            this._endMatch(client.match, client, "peerLeft");
        }
        client.state = "closed";
    }

    receive(client, message) {
        const type = message && message.type;
        if (client.state === "new") {
            if (type !== "hello") {
                return this._unexpected(client, type);
            }
            if (message.protocol !== PROTOCOL) {
                client.send({ type: "error", reason: "protocol", expected: PROTOCOL });
                client.close(1008, "protocol");
                return;
            }
            client.build = String(message.build || "").slice(0, 64);
            client.state = "idle";
            const { online, searching } = this.stats();
            client.send({ type: "welcome", id: client.id, protocol: PROTOCOL, online, searching, iceServers: this.iceServers });
            return;
        }
        switch (type) {
            case "search":
                if (client.state !== "idle") return this._unexpected(client, type);
                return this._search(client);
            case "cancel":
                if (client.state !== "searching") return this._unexpected(client, type);
                this._dequeue(client);
                client.state = "idle";
                client.send({ type: "cancelled" });
                return;
            case "signal":
                if (client.state !== "matched") return this._unexpected(client, type);
                this._opponent(client).send({ type: "signal", data: message.data });
                return;
            case "done": {
                if (client.state !== "matched") return this._unexpected(client, type);
                const match = client.match;
                match.done.add(client);
                if (match.done.size === 2) {
                    this._endMatch(match, null, "matchEnded");
                }
                return;
            }
            case "leave":
                if (client.state !== "matched") return this._unexpected(client, type);
                this._endMatch(client.match, client, "peerLeft");
                client.send({ type: "matchEnded" });
                return;
            default:
                return this._unexpected(client, type);
        }
    }

    /* Fails matches past the timeout and sends the player count where it changed. Call about once a second. */
    tick() {
        const now = this.now();
        for (const match of [...this.matches.values()]) {
            if (now - match.created >= this.matchTimeoutMs) {
                this._endMatch(match, null, "matchFailed", { reason: "timeout" });
            }
        }
        const { online, searching } = this.stats();
        const key = `${online}/${searching}`;
        if (key !== this.lastCount) {
            this.lastCount = key;
            for (const client of this.clients) {
                if (client.state !== "new") {
                    client.send({ type: "count", online, searching });
                }
            }
        }
    }

    /* Welcomed clients, clients searching, and matches in progress. */
    stats() {
        let online = 0, searching = 0;
        for (const client of this.clients) {
            if (client.state !== "new") online++;
            if (client.state === "searching") searching++;
        }
        return { online, searching, matches: this.matches.size };
    }

    _search(client) {
        const queue = this.queues.get(client.build) || [];
        this.queues.set(client.build, queue);
        const host = queue.shift();
        if (!host) {
            queue.push(client);
            client.state = "searching";
            client.send({ type: "searching" });
            return;
        }
        if (queue.length === 0) {
            this.queues.delete(client.build);
        }
        const match = { id: this.randomId(), host, guest: client, seed: this.randomSeed(), created: this.now(), done: new Set() };
        this.matches.set(match.id, match);
        for (const [player, role, opponent] of [[host, "host", client], [client, "guest", host]]) {
            player.state = "matched";
            player.match = match;
            player.send({ type: "matched", matchId: match.id, role, opponent: opponent.id, seed: match.seed });
        }
    }

    _dequeue(client) {
        const queue = this.queues.get(client.build);
        if (!queue) return;
        const index = queue.indexOf(client);
        if (index >= 0) queue.splice(index, 1);
        if (queue.length === 0) this.queues.delete(client.build);
    }

    _opponent(client) {
        return client.match.host === client ? client.match.guest : client.match.host;
    }

    /* Ends MATCH and returns both players to idle. Every player but LEAVER gets a NOTICE message. */
    _endMatch(match, leaver, notice, extra = {}) {
        if (!this.matches.delete(match.id)) return;
        for (const player of [match.host, match.guest]) {
            player.match = null;
            if (player.state === "matched") player.state = "idle";
            if (player !== leaver && this.clients.has(player)) {
                player.send({ type: notice, ...extra });
            }
        }
    }

    _unexpected(client, type) {
        client.send({ type: "error", reason: "unexpected", got: typeof type === "string" ? type.slice(0, 32) : null, state: client.state });
    }
}

module.exports = { Matchmaker, PROTOCOL };
