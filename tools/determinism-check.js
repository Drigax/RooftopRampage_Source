#!/usr/bin/env node
/*
 * Determinism check for a production build: serves BUILD_DIR, starts a one-player game in headless Chromium, pauses
 * the real-time loop and steps the simulation itself through window.rooftopRampage.debug, with scripted inputs for
 * player 1 and the CPU playing player 2. Checks that:
 *   1. a snapshot saved, restored and saved again gives the same bytes;
 *   2. replaying TICKS ticks from a restored snapshot gives the same state hash on every tick;
 *   3. a rollback (run ahead on wrong inputs, restore the earlier snapshot, re-run on the right ones) ends on the same
 *      hash as the straight run;
 *   4. the run had hits in it (some player lost health), so the check covered combat.
 *
 * Usage: node tools/determinism-check.js [BUILD_DIR=dist] [TICKS=900] [RENDERER=webgl]
 *   npm run build && npm run determinism
 *
 * Exits 1 on any mismatch or page error. Needs Playwright's Chromium: `npx playwright-core install chromium`.
 */
const fs = require("fs");
const path = require("path");
const { chromium } = require("playwright-core");
const { serve } = require("./static-server");

const buildDir = path.resolve(process.argv[2] || "dist");
const ticks = Number(process.argv[3] || 900);
const renderer = process.argv[4] || "webgl";

/* Runs in the page: the checks above, returning their results. */
function checkInPage(ticks) {
    const rr = window.rooftopRampage;
    const debug = rr.debug;
    /* Scripted inputs for player 1 from a fixed seed: walk at the CPU, jump, dash and attack in bursts. */
    let seed = 12345;
    const random = () => {
        let t = (seed = (seed + 0x6D2B79F5) | 0);
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const script = [];
    let held = { x: 127, y: 0, buttons: 0 };
    for (let i = 0; i < ticks; i++) {
        if (i % 12 === 0) {
            const r = random();
            held = {
                x: r < 0.6 ? 127 : r < 0.8 ? -127 : 0,
                y: random() < 0.15 ? 127 : 0,
                buttons: (random() < 0.15 ? 1 : 0) | (random() < 0.1 ? 2 : 0) | (random() < 0.45 ? 4 : 0) | (random() < 0.25 ? 8 : 0)
                    | (random() < 0.03 ? 16 : 0)
            };
        }
        script.push(held);
    }
    const wrong = script.map((input) => ({ x: -input.x, y: 0, buttons: input.buttons ^ 4 }));
    /* The CPU's entry is left out, so it plays from its own decisions and the seeded random numbers. */
    const run = (inputs, from, to, hashes) => {
        for (let i = from; i < to; i++) {
            debug.stepSim([inputs[i]]);
            if (hashes) hashes.push(debug.hashSim());
        }
    };

    debug.setSimPaused(true);
    const start = debug.saveSim();
    const results = {};

    debug.loadSim(start);
    const again = debug.saveSim();
    results.roundTrip = start.length === again.length && start.every((b, i) => b === again[i]);
    results.snapshotBytes = start.length;

    const healthAtStart = rr.getMatchState().players.map((p) => p.health + p.stocks * 1000);
    const first = [];
    run(script, 0, ticks, first);
    const healthAtEnd = rr.getMatchState().players.map((p) => p.health + p.stocks * 1000);
    results.combat = healthAtEnd.some((h, i) => h < healthAtStart[i]);
    results.healthAtEnd = rr.getMatchState().players;

    debug.loadSim(start);
    const second = [];
    run(script, 0, ticks, second);
    const diverged = first.findIndex((h, i) => h !== second[i]);
    results.replayDivergedAt = diverged;

    const split = Math.floor(ticks / 2);
    debug.loadSim(start);
    run(script, 0, split);
    const checkpoint = debug.saveSim();
    run(wrong, split, Math.min(ticks, split + 60));
    debug.loadSim(checkpoint);
    run(script, split, ticks);
    results.rollbackHash = debug.hashSim();
    results.straightHash = first[first.length - 1];

    debug.setSimPaused(false);
    return results;
}

(async () => {
    if (!fs.existsSync(path.join(buildDir, "index.html"))) {
        console.error(`no index.html in ${buildDir}: run npm run build first`);
        process.exit(1);
    }
    const server = await serve(buildDir);
    const url = `http://127.0.0.1:${server.address().port}/` + (renderer === "webgl" ? "?renderer=webgl" : "");
    const browser = await chromium.launch({ args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader",
        "--enable-unsafe-webgpu", "--enable-features=Vulkan", "--use-webgpu-adapter=swiftshader"] });
    const failures = [];
    try {
        const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
        page.on("pageerror", (e) => failures.push(`page error: ${e.message}`));
        await page.goto(url, { waitUntil: "load" });
        await page.waitForTimeout(8000);
        const holdKey = async (key) => { await page.keyboard.down(key); await page.waitForTimeout(200); await page.keyboard.up(key); await page.waitForTimeout(300); };

        /* Title, then One Player, then confirm character and level. */
        await page.keyboard.press("Enter");
        await page.waitForTimeout(2000);
        const box = await page.locator("#renderCanvas").boundingBox();
        await page.mouse.click(box.x + box.width * 0.5, box.y + box.height * 0.63);
        await page.waitForTimeout(2000);
        for (let i = 0; i < 2 && await page.evaluate(() => window.rooftopRampage.getMenu() !== null); i++) {
            await holdKey("KeyJ");
        }
        if (await page.evaluate(() => window.rooftopRampage.getMenu() !== null)) {
            throw new Error("the session menus did not lead to a game");
        }
        await page.waitForTimeout(1000);

        const r = await page.evaluate(checkInPage, ticks);
        console.log(`snapshot: ${r.snapshotBytes} bytes`);
        console.log(`save, restore, save: ${r.roundTrip ? "same bytes" : "DIFFERENT bytes"}`);
        if (!r.roundTrip) failures.push("a restored snapshot saves different bytes");
        console.log(`replay of ${ticks} ticks: ${r.replayDivergedAt < 0 ? "same hash on every tick" : `diverged at tick ${r.replayDivergedAt}`}`);
        if (r.replayDivergedAt >= 0) failures.push(`replay diverged at tick ${r.replayDivergedAt}`);
        console.log(`rollback: ${r.rollbackHash === r.straightHash ? "same" : "DIFFERENT"} final hash (${r.rollbackHash} vs ${r.straightHash})`);
        if (r.rollbackHash !== r.straightHash) failures.push("rollback ends on a different hash");
        console.log(`players at the end: ${JSON.stringify(r.healthAtEnd)}`);
        if (!r.combat) failures.push("no player lost health, so the run did not cover combat");
    } catch (e) {
        failures.push(e.message);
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
