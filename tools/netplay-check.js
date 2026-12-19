#!/usr/bin/env node
/*
 * Netplay harness for a test build (npm run build:test): two pages play one netplay session against each other in
 * headless Chromium, through the debug hooks' bridge transport. This script relays every message between the pages
 * with simulated network conditions: a one-way latency, uniform jitter, and loss on unreliable messages (reliable
 * messages arrive in order and are never lost). Both players play scripted input from fixed seeds.
 *
 * For each network profile it plays SECONDS of real time, then checks:
 *   - both peers started and reached a battle;
 *   - the state hashes after every confirmed tick both peers still hold match;
 *   - no desync was reported;
 *   - under latency, rollbacks happened and none went deeper than MAX_ROLLBACK ticks;
 *   - each peer's smoothed frame advantage is within 3 ticks, the peers' ticks are within 15, and under 2% of ticks
 *     stalled.
 * Then, on the last profile, it moves player 1 on the host only: a desync must be reported within 3 s, and the hashes
 * of confirmed ticks after the resynchronization must match again.
 *
 * Usage: node tools/netplay-check.js [BUILD_DIR=dist-test] [SECONDS=20]
 *
 * Exits 1 on a failed check or a page error. Needs Playwright's Chromium: `npx playwright-core install chromium`.
 */
const path = require("path");
const { chromium } = require("playwright-core");
const { serve } = require("./static-server");

const buildDir = path.resolve(process.argv[2] || "dist-test");
const seconds = Number(process.argv[3] || 20);
const PROFILES = [
    { name: "lan", latency: 5, jitter: 2, loss: 0 },
    { name: "wan", latency: 60, jitter: 20, loss: 0.05 }
];
const MAX_ROLLBACK = 20;
const SEED = 4242;

function relay(pages, profile, counters) {
    const lastReliable = {};
    return (fromIndex) => async (_source, to, kind, bytes, reliable) => {
        const target = pages[1 - fromIndex];
        const from = fromIndex === 0 ? "host" : "guest";
        let delay = profile.latency + (Math.random() * 2 - 1) * profile.jitter;
        if (!reliable && Math.random() < profile.loss) {
            counters.dropped++;
            return;
        }
        if (reliable) {
            const now = Date.now();
            const at = Math.max(now + delay, (lastReliable[fromIndex] || 0) + 0.01);
            lastReliable[fromIndex] = at;
            delay = at - now;
        }
        counters.sent++;
        setTimeout(() => {
            target.evaluate(([f, k, b]) => window.rooftopRampage.net.deliver(f, k, b), [from, kind, bytes]).catch(() => { /* Page closed. */ });
        }, Math.max(0, delay));
    };
}

async function openPage(browser, url, failures, label) {
    const page = await browser.newPage({ viewport: { width: 640, height: 480 } });
    page.on("pageerror", (e) => failures.push(`${label} page error: ${e.message}`));
    await page.goto(url, { waitUntil: "load" });
    return page;
}

(async () => {
    const server = await serve(buildDir);
    const url = `http://127.0.0.1:${server.address().port}/?renderer=webgl`;
    const browser = await chromium.launch({ args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"] });
    const failures = [];
    const check = (ok, message) => { console.log(`  ${message}: ${ok ? "ok" : "FAILED"}`); if (!ok) failures.push(message); };
    try {
        for (const [index, profile] of PROFILES.entries()) {
            console.log(`${profile.name}: ${profile.latency} ms one way, ±${profile.jitter} ms jitter, ${profile.loss * 100}% unreliable loss, ${seconds} s`);
            const pages = [await openPage(browser, url, failures, "host"), await openPage(browser, url, failures, "guest")];
            const counters = { sent: 0, dropped: 0 };
            const send = relay(pages, profile, counters);
            await Promise.all(pages.map((page, i) => page.exposeBinding("rrNetSend", send(i))));
            await Promise.all(pages.map((page) => page.waitForFunction(() => window.rooftopRampage && window.rooftopRampage.net, null, { timeout: 30000 })));
            await pages[0].waitForTimeout(6000);
            for (const page of pages) {
                await page.keyboard.press("Enter");
            }
            await pages[0].waitForTimeout(1000);
            await pages[0].evaluate((seed) => window.rooftopRampage.net.startBridge({ host: true, localId: "host", remoteId: "guest", seed, inputSeed: 11 }), SEED);
            await pages[1].evaluate((seed) => window.rooftopRampage.net.startBridge({ host: false, localId: "guest", remoteId: "host", seed, inputSeed: 22 }), SEED);
            await pages[0].waitForTimeout(seconds * 1000);

            const stats = await Promise.all(pages.map((page) => page.evaluate(() => window.rooftopRampage.net.stats())));
            const hashes = await Promise.all(pages.map((page) => page.evaluate(() => window.rooftopRampage.net.confirmedHashes())));
            stats.forEach((s, i) => console.log(`  ${i ? "guest" : "host "}: ${JSON.stringify(s)}`));
            console.log(`  relay: ${counters.sent} delivered, ${counters.dropped} dropped`);
            check(stats.every((s) => s && s.started), "both peers started");
            check(stats.every((s) => s && s.phase === "Battle"), `both peers reached a battle (${stats.map((s) => s && s.phase)})`);
            const common = Object.keys(hashes[0] || {}).filter((tick) => tick in (hashes[1] || {}));
            const mismatched = common.filter((tick) => hashes[0][tick] !== hashes[1][tick]);
            check(common.length >= 300 && mismatched.length === 0,
                `confirmed hashes match on ${common.length - mismatched.length} of ${common.length} common ticks${mismatched.length ? ` (first mismatch at tick ${mismatched[0]})` : ""}`);
            check(stats.every((s) => s && s.desyncs === 0), "no desync reported");
            if (profile.latency >= 30) {
                check(stats.some((s) => s.rollbacks > 0), "rollbacks happened");
                check(stats.every((s) => s.maxRollback <= MAX_ROLLBACK), `deepest rollback within ${MAX_ROLLBACK} ticks (${stats.map((s) => s.maxRollback)})`);
            }
            check(stats.every((s) => Math.abs(s.frameAdvantage) <= 3), `frame advantage within 3 ticks (${stats.map((s) => s.frameAdvantage.toFixed(2))})`);
            check(Math.abs(stats[0].currentTick - stats[1].currentTick) <= 15, `peers' ticks within 15 (${stats.map((s) => s.currentTick)})`);
            check(stats.every((s) => s.stalledTicks <= s.ticks * 0.02), `stalled ticks under 2% (${stats.map((s) => s.stalledTicks)})`);

            if (index === PROFILES.length - 1) {
                console.log("desync recovery: player 1 moved on the host only");
                const before = stats.map((s) => s.desyncs);
                const perturbTick = (await pages[0].evaluate(() => window.rooftopRampage.net.stats())).currentTick;
                await pages[0].evaluate(() => window.rooftopRampage.net.perturb());
                let after = before;
                for (let waited = 0; waited < 3000 && after.every((d, i) => d === before[i]); waited += 250) {
                    await pages[0].waitForTimeout(250);
                    after = await Promise.all(pages.map((page) => page.evaluate(() => window.rooftopRampage.net.stats().desyncs)));
                }
                check(after.some((d, i) => d > before[i]), `desync reported (${after})`);
                await pages[0].waitForTimeout(4000);
                const late = await Promise.all(pages.map((page) => page.evaluate(() => window.rooftopRampage.net.confirmedHashes())));
                const recovered = Object.keys(late[0] || {}).filter((tick) => tick in (late[1] || {}) && Number(tick) > perturbTick + 180);
                const bad = recovered.filter((tick) => late[0][tick] !== late[1][tick]);
                check(recovered.length >= 60 && bad.length === 0, `hashes match again after the resync on ${recovered.length - bad.length} of ${recovered.length} ticks`);
            }
            await Promise.all(pages.map((page) => page.close()));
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
