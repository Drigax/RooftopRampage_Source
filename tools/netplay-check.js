#!/usr/bin/env node
/*
 * Netplay harness for a test build (npm run build:test): pairs of pages play netplay sessions against each other in
 * headless Chromium, through the debug hooks' bridge transport. This script relays every message between the two pages
 * of a pair with simulated network conditions: a one-way latency, uniform jitter, loss on unreliable messages, and an
 * extra hold on reliable messages (reliable messages arrive in order and are never lost, as on a WebRTC reliable
 * channel, where a retransmission holds back every message behind it). Both players play scripted input.
 *
 * Scenarios, each on a fresh pair of pages:
 *   lan, wan         SECONDS of play. Both peers reach a battle; the state hashes of every confirmed tick both peers
 *                    hold match; no desync; under latency, rollbacks happen and none goes deeper than MAX_ROLLBACK;
 *                    frame advantage within 3 ticks, the peers' ticks within 15, under 2% of ticks stalled.
 *   resync           Reliable messages held 250 ms extra, so each state sync arrives after host inputs sent later.
 *                    Player 1 loses 1 health on the host only, three times: every perturbation is resynced once, the
 *                    guest's confirmed tick keeps advancing, and the hashes match after each resync.
 *   resync-unfixed   The same with the adapter's resync handling off (sent inputs not kept, no resend). Reported, not
 *                    checked: it shows whether the resync scenario reaches the failure the handling prevents.
 *   exit             Player 2 is knocked out until the battle ends; the host chooses Exit on the post-game menu. Both
 *                    peers end with reason "exit" from the same simulation tick and return to the main menu.
 *   leave            The guest ends its session: the host ends with reason "left".
 *   silent           The relay drops everything in both directions: both peers end with reason "timeout" after the
 *                    3 s silence timeout.
 *   disconnect       The guest's page closes and the relay reports the disconnect: the host ends with "disconnected".
 *
 * Usage: node tools/netplay-check.js [BUILD_DIR=dist-test] [SECONDS=20] [SCENARIO...]
 *
 * Exits 1 on a failed check or a page error. Needs Playwright's Chromium: `npx playwright-core install chromium`.
 */
const path = require("path");
const { chromium } = require("playwright-core");
const { serve } = require("./static-server");

const buildDir = path.resolve(process.argv[2] || "dist-test");
const seconds = Number(process.argv[3] || 20);
const only = process.argv.slice(4);
const LAN = { latency: 5, jitter: 2, loss: 0, reliableHold: 0 };
const WAN = { latency: 60, jitter: 20, loss: 0.05, reliableHold: 0 };
const MAX_ROLLBACK = 20;
const SEED = 4242;
const SILENCE_MS = 3000;

/* Relays one pair's messages under PROFILE. Reliable messages go through one queue per direction, delivered strictly
   in order when each comes due; separate timers could fire out of order. cut drops everything; disconnect(i) reports
   page i gone to the other. */
function makeRelay(pages, profile) {
    const relay = { sent: 0, dropped: 0, cut: false, queues: [[], []] };
    const ids = ["host", "guest"];
    const deliver = (toIndex, from, kind, bytes, delay) => setTimeout(() => {
        pages[toIndex].evaluate(([f, k, b]) => window.rooftopRampage.net.deliver(f, k, b), [from, kind, bytes]).catch(() => { /* Page closed. */ });
    }, Math.max(0, delay));
    relay.binding = (fromIndex) => (_source, _to, kind, bytes, reliable) => {
        if (relay.cut || (!reliable && Math.random() < profile.loss)) {
            relay.dropped++;
            return;
        }
        const delay = profile.latency + (Math.random() * 2 - 1) * profile.jitter;
        relay.sent++;
        if (!reliable) {
            deliver(1 - fromIndex, ids[fromIndex], kind, bytes, delay);
            return;
        }
        const queue = relay.queues[fromIndex];
        const due = Math.max(Date.now() + delay + profile.reliableHold, queue.length ? queue[queue.length - 1].due : 0);
        queue.push({ due, kind, bytes });
        if (queue.length === 1) pump(fromIndex);
    };
    const pump = (fromIndex) => {
        const queue = relay.queues[fromIndex];
        if (!queue.length) return;
        setTimeout(() => {
            while (queue.length && queue[0].due <= Date.now()) {
                const { kind, bytes } = queue.shift();
                deliver(1 - fromIndex, ids[fromIndex], kind, bytes, 0);
            }
            pump(fromIndex);
        }, Math.max(0, queue[0].due - Date.now()));
    };
    relay.disconnect = (goneIndex) => deliver(1 - goneIndex, ids[goneIndex], "disconnect", [], profile.latency);
    return relay;
}

async function openPair(browser, url, failures, profile, options) {
    const pages = [];
    for (const label of ["host", "guest"]) {
        const page = await browser.newPage({ viewport: { width: 640, height: 480 } });
        page.on("pageerror", (e) => failures.push(`${label} page error: ${e.message}`));
        await page.goto(url, { waitUntil: "load" });
        pages.push(page);
    }
    const relay = makeRelay(pages, profile);
    await Promise.all(pages.map((page, i) => page.exposeBinding("rrNetSend", relay.binding(i))));
    await Promise.all(pages.map((page) => page.waitForFunction(() => window.rooftopRampage && window.rooftopRampage.net, null, { timeout: 30000 })));
    await pages[0].waitForTimeout(6000);
    for (const page of pages) {
        await page.keyboard.press("Enter");
    }
    await pages[0].waitForTimeout(1000);
    const common = { seed: SEED, silenceTimeoutMs: SILENCE_MS, ...options.common };
    await pages[0].evaluate((o) => window.rooftopRampage.net.startBridge(o), { host: true, localId: "host", remoteId: "guest", inputSeed: 11, ...common, ...options.host });
    await pages[1].evaluate((o) => window.rooftopRampage.net.startBridge(o), { host: false, localId: "guest", remoteId: "host", inputSeed: 22, ...common, ...options.guest });
    const pair = {
        pages, relay,
        stats: () => Promise.all(pages.map((page) => page.isClosed() ? null : page.evaluate(() => window.rooftopRampage.net.stats()))),
        hashes: () => Promise.all(pages.map((page) => page.evaluate(() => window.rooftopRampage.net.confirmedHashes()))),
        ends: () => Promise.all(pages.map((page) => page.isClosed() ? null : page.evaluate(() => window.rooftopRampage.net.lastEnd()))),
        wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        /* Polls until TEST() is true or MS pass; returns whether it became true. */
        waitFor: async (test, ms) => {
            for (let waited = 0; waited < ms; waited += 250) {
                if (await test()) return true;
                await pair.wait(250);
            }
            return test();
        },
        close: () => Promise.all(pages.map((page) => page.isClosed() ? null : page.close()))
    };
    return pair;
}

function compareHashes(hashes, afterTick = -Infinity) {
    const common = Object.keys(hashes[0] || {}).filter((tick) => tick in (hashes[1] || {}) && Number(tick) > afterTick);
    const mismatched = common.filter((tick) => hashes[0][tick] !== hashes[1][tick]);
    return { common: common.length, mismatched };
}

function printStats(stats) {
    stats.forEach((s, i) => {
        if (!s) return;
        const { desyncTicks, resyncTicks, ...rest } = s;
        console.log(`  ${i ? "guest" : "host "}: ${JSON.stringify({ ...rest, frameAdvantage: Number(rest.frameAdvantage.toFixed(2)) })}`);
    });
}

async function steady(pair, check, profile) {
    await pair.wait(seconds * 1000);
    const stats = await pair.stats();
    printStats(stats);
    console.log(`  relay: ${pair.relay.sent} delivered, ${pair.relay.dropped} dropped`);
    check(stats.every((s) => s && s.started), "both peers started");
    check(stats.every((s) => s && s.phase === "Battle"), `both peers reached a battle (${stats.map((s) => s && s.phase)})`);
    const { common, mismatched } = compareHashes(await pair.hashes());
    check(common >= 300 && mismatched.length === 0,
        `confirmed hashes match on ${common - mismatched.length} of ${common} common ticks${mismatched.length ? ` (first mismatch at tick ${mismatched[0]})` : ""}`);
    check(stats.every((s) => s.desyncs === 0 && s.resyncs === 0), "no desync or resync");
    if (profile.latency >= 30) {
        check(stats.some((s) => s.rollbacks > 0), "rollbacks happened");
        check(stats.every((s) => s.maxRollback <= MAX_ROLLBACK), `deepest rollback within ${MAX_ROLLBACK} ticks (${stats.map((s) => s.maxRollback)})`);
    }
    check(stats.every((s) => Math.abs(s.frameAdvantage) <= 3), `frame advantage within 3 ticks (${stats.map((s) => s.frameAdvantage.toFixed(2))})`);
    check(Math.abs(stats[0].currentTick - stats[1].currentTick) <= 15, `peers' ticks within 15 (${stats.map((s) => s.currentTick)})`);
    check(stats.every((s) => s.stalledTicks <= s.ticks * 0.02), `stalled ticks under 2% (${stats.map((s) => s.stalledTicks)})`);
}

const SCENARIOS = {
    async lan(pair, check) { await steady(pair, check, LAN); },
    async wan(pair, check) { await steady(pair, check, WAN); },

    async resync(pair, check, report = false) {
        await pair.waitFor(async () => (await pair.stats()).every((s) => s && s.started && s.phase === "Battle"), 30000);
        const log = report ? (ok, m) => console.log(`  ${m}: ${ok ? "yes" : "no"}`) : check;
        for (let round = 1; round <= 3; round++) {
            const before = await pair.stats();
            await pair.pages[0].evaluate(() => window.rooftopRampage.net.perturb());
            const detected = await pair.waitFor(async () => (await pair.stats())[1].resyncs > before[1].resyncs, 4000);
            await pair.wait(3000);
            const after = await pair.stats();
            const hashes = compareHashes(await pair.hashes(), after[1].resyncTicks[after[1].resyncTicks.length - 1] ?? 0);
            const advanced = after[1].confirmedTick - before[1].confirmedTick;
            console.log(`  round ${round}: desyncs ${after.map((s) => s.desyncs)}, guest resyncs ${after[1].resyncs}, host resends ${after[0].resends}, guest confirmed +${advanced} ticks, stalled ${after.map((s) => s.stalledTicks)}`);
            log(detected, `round ${round}: the guest resynced`);
            log(after[1].resyncs === round, `round ${round}: one resync per perturbation (${after[1].resyncs})`);
            log(advanced >= 120 && after.every((s) => s.running), `round ${round}: the guest's confirmed tick kept advancing and both sessions run`);
            log(hashes.common >= 60 && hashes.mismatched.length === 0, `round ${round}: hashes match after the resync on ${hashes.common - hashes.mismatched.length} of ${hashes.common} ticks`);
        }
        printStats(await pair.stats());
    },

    async desync(pair, check) { await SCENARIOS.resync(pair, check); },

    async "resync-unfixed"(pair, check) { await SCENARIOS.resync(pair, check, true); },

    async exit(pair, check) {
        const ended = await pair.waitFor(async () => (await pair.ends()).every((e) => e), 60000);
        const ends = await pair.ends();
        const stats = await pair.stats();
        console.log(`  ends: ${JSON.stringify(ends)}; phases ${stats.map((s) => s.phase)}`);
        check(ended && ends.every((e) => e && e.reason === "exit"), "both peers ended with reason exit");
        check(ends[0] && ends[1] && ends[0].endedSimTick !== null && ends[0].endedSimTick === ends[1].endedSimTick,
            `the session ended on the same simulation tick (${ends.map((e) => e && e.endedSimTick)})`);
        check(stats.every((s) => !s.running && s.phase === "None"), "both peers returned to the main menu");
        check(stats.every((s) => s.desyncs === 0), "no desync reported");
    },

    async leave(pair, check) {
        await pair.waitFor(async () => (await pair.stats()).every((s) => s && s.started), 30000);
        await pair.wait(2000);
        await pair.pages[1].evaluate(() => window.rooftopRampage.net.end());
        const start = Date.now();
        await pair.waitFor(async () => (await pair.ends())[0], 3000);
        const ends = await pair.ends();
        check(ends[0] && ends[0].reason === "left", `the host ended with reason left (${JSON.stringify(ends[0])}, ${Date.now() - start} ms)`);
        check((await pair.stats())[0].phase === "None", "the host returned to the main menu");
    },

    async silent(pair, check) {
        await pair.waitFor(async () => (await pair.stats()).every((s) => s && s.started), 30000);
        await pair.wait(2000);
        pair.relay.cut = true;
        const start = Date.now();
        await pair.waitFor(async () => (await pair.ends()).every((e) => e), SILENCE_MS + 4000);
        const elapsed = Date.now() - start;
        const ends = await pair.ends();
        check(ends.every((e) => e && e.reason === "timeout"), `both peers ended with reason timeout (${ends.map((e) => e && e.reason)})`);
        check(elapsed >= SILENCE_MS - 500 && elapsed <= SILENCE_MS + 3000, `the timeout came ${elapsed} ms after the cut (silence timeout ${SILENCE_MS} ms)`);
        check((await pair.stats()).every((s) => s.phase === "None"), "both peers returned to the main menu");
    },

    async disconnect(pair, check) {
        await pair.waitFor(async () => (await pair.stats()).every((s) => s && s.started), 30000);
        await pair.wait(2000);
        await pair.pages[1].close();
        pair.relay.disconnect(1);
        const start = Date.now();
        await pair.waitFor(async () => (await pair.ends())[0], 2000);
        const end = (await pair.ends())[0];
        check(end && end.reason === "disconnected", `the host ended with reason disconnected (${JSON.stringify(end)}, ${Date.now() - start} ms)`);
        check((await pair.stats())[0].phase === "None", "the host returned to the main menu");
    }
};

const PLANS = [
    { name: "lan", profile: LAN, options: {} },
    { name: "wan", profile: WAN, options: {} },
    { name: "desync", profile: WAN, options: {} },
    { name: "resync", profile: { ...WAN, reliableHold: 250 }, options: {} },
    { name: "resync-unfixed", profile: { ...WAN, reliableHold: 250 }, options: { common: { keepSentInputs: false, resendAfterResync: false } } },
    { name: "exit", profile: LAN, options: { common: { knockoutFromTick: 600 }, host: { exitOnPostGame: true } } },
    { name: "leave", profile: LAN, options: {} },
    { name: "silent", profile: LAN, options: {} },
    { name: "disconnect", profile: LAN, options: {} }
];

(async () => {
    const server = await serve(buildDir);
    const url = `http://127.0.0.1:${server.address().port}/?renderer=webgl&mm=off`;
    const browser = await chromium.launch({ args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"] });
    const failures = [];
    try {
        for (const plan of PLANS.filter((p) => !only.length || only.includes(p.name))) {
            const p = plan.profile;
            console.log(`${plan.name}: ${p.latency} ms one way, ±${p.jitter} ms jitter, ${p.loss * 100}% unreliable loss${p.reliableHold ? `, reliable held ${p.reliableHold} ms` : ""}`);
            const pair = await openPair(browser, url, failures, p, plan.options);
            const check = (ok, message) => { console.log(`  ${message}: ${ok ? "ok" : "FAILED"}`); if (!ok) failures.push(`${plan.name}: ${message}`); };
            try {
                await SCENARIOS[plan.name](pair, check);
            } finally {
                await pair.close();
            }
        }
    } catch (e) {
        failures.push(e.stack || e.message);
    } finally {
        await browser.close();
        server.close();
    }
    if (failures.length) {
        console.log("FAIL");
        failures.forEach((f) => console.log(`  ${f}`));
        process.exit(1);
    }
    console.log("PASS");
})();
