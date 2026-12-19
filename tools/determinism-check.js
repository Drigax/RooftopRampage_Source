#!/usr/bin/env node
/*
 * Determinism check for a test build (npm run build:test): serves BUILD_DIR, leaves the title screen in headless Chromium, pauses
 * the real-time loop and steps the simulation itself through window.rooftopRampage.debug. A one-player session starts
 * from a fixed seed at character select; scripted inputs for player 1 confirm the menus and then fight, and the CPU
 * plays player 2. Checks that:
 *   1. two sessions started from the same seed save the same bytes;
 *   2. a snapshot saved, restored and saved again gives the same bytes;
 *   3. the scripted menu presses reach a game;
 *   4. replaying TICKS ticks from the session's start gives the same state hash on every tick;
 *   5. a pause press in the game opens the pause menu with the players frozen, and a second press resumes;
 *   6. rollbacks (run ahead on wrong inputs, restore the earlier snapshot, re-run on the right ones) end on the same
 *      hash as the straight run: one from the menus across the start of the game, one across the pause, one later;
 *   7. the run had hits in it (some player lost health), so the check covered combat;
 *   8. knocking out the CPU's two stocks decides the result in the simulation, player 1 winning, on the same tick
 *      and with the same hash in two runs from the same snapshot, and a Rematch press in the post-game menu starts
 *      the next game with the win recorded.
 *
 * Usage: node tools/determinism-check.js [BUILD_DIR=dist-test] [TICKS=900] [RENDERER=webgl]
 *   npm run build:test && npm run determinism
 *
 * Exits 1 on any mismatch or page error. Needs Playwright's Chromium: `npx playwright-core install chromium`.
 */
const fs = require("fs");
const path = require("path");
const { chromium } = require("playwright-core");
const { serve } = require("./static-server");

const buildDir = path.resolve(process.argv[2] || "dist-test");
const ticks = Number(process.argv[3] || 900);
const renderer = process.argv[4] || "webgl";

/* Runs in the page: the checks above, returning their results. */
function checkInPage(ticks) {
    const rr = window.rooftopRampage;
    const debug = rr.debug;
    const SEED = 42;
    const CONFIRM = 64;
    const PAUSE = 32;
    const PAUSE_AT = 200;
    const RESUME_AT = 260;
    const MENU_TICKS = 30;
    const idle = { x: 0, y: 0, buttons: 0 };
    const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

    /* Player 1's script: select on ticks 5 and 15 (character, then level when player 1 picks it), then fight from a
       fixed seed: walk at the CPU, jump, dash and attack in bursts. */
    let seed = 12345;
    const random = () => {
        let t = (seed = (seed + 0x6D2B79F5) | 0);
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const script = [];
    let held = idle;
    for (let i = 0; i < ticks; i++) {
        if (i < MENU_TICKS) {
            script.push(i === 5 || i === 15 ? { x: 0, y: 0, buttons: CONFIRM } : idle);
            continue;
        }
        /* Pause on PAUSE_AT, stay idle on the pause menu, and press pause again on RESUME_AT to resume. */
        if (i >= PAUSE_AT && i <= RESUME_AT) {
            script.push(i === PAUSE_AT || i === RESUME_AT ? { x: 0, y: 0, buttons: PAUSE } : idle);
            continue;
        }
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
    /* Wrong inputs move the cursor and never select, so a rollback from the menus has to undo staying in them. */
    const wrong = script.map((input) => ({ x: -input.x || 127, y: 0, buttons: input.buttons & ~CONFIRM }));
    /* The CPU's entry is left out, so it plays from its own decisions and the seeded random numbers. */
    const run = (inputs, from, to, hashes) => {
        for (let i = from; i < to; i++) {
            debug.stepSim([inputs[i]]);
            if (hashes) hashes.push(debug.hashSim());
        }
    };
    const results = {};

    debug.setSimPaused(true);
    debug.beginSession(1, SEED);
    const first = debug.saveSim();
    debug.beginSession(1, SEED);
    const start = debug.saveSim();
    results.sessionStart = same(first, start);
    results.snapshotBytes = start.length;

    debug.loadSim(start);
    results.roundTrip = same(start, debug.saveSim());

    const straight = [];
    run(script, 0, MENU_TICKS, straight);
    results.phaseAfterMenus = debug.getPhase();
    const battleStart = debug.saveSim();
    const healthAtStart = rr.getMatchState().players.map((p) => p.health + p.stocks * 100000);
    run(script, MENU_TICKS, PAUSE_AT + 5, straight);
    const pausedAt = rr.getMatchState().players.map((p) => p.x);
    results.phaseInPause = debug.getPhase();
    run(script, PAUSE_AT + 5, RESUME_AT - 5, straight);
    results.stillInPause = same(pausedAt, rr.getMatchState().players.map((p) => p.x)) && debug.getPhase() === "Paused";
    run(script, RESUME_AT - 5, RESUME_AT + 5, straight);
    results.phaseAfterResume = debug.getPhase();
    run(script, RESUME_AT + 5, ticks, straight);
    results.combat = rr.getMatchState().players.some((p, i) => p.health + p.stocks * 100000 < healthAtStart[i]);
    results.playersAtEnd = rr.getMatchState().players;

    debug.loadSim(start);
    const replay = [];
    run(script, 0, ticks, replay);
    results.replayDivergedAt = straight.findIndex((h, i) => h !== replay[i]);

    results.rollbacks = [10, PAUSE_AT - 10, Math.floor((MENU_TICKS + ticks) / 2)].map((split) => {
        debug.loadSim(start);
        run(script, 0, split);
        const checkpoint = debug.saveSim();
        run(wrong, split, Math.min(ticks, split + 60));
        debug.loadSim(checkpoint);
        run(script, split, ticks);
        return { split, hash: debug.hashSim(), straight: straight[straight.length - 1] };
    });

    /* Game end: player 1 stands still while the CPU loses both stocks; the second knockout waits out the getup. Then
       player 1 presses select on Rematch, which the CPU chose already. */
    const playToResult = () => {
        debug.loadSim(battleStart);
        debug.knockOut(1);
        let tick = 0;
        while (rr.getMatchState().players[1].dead && tick < 1200) { debug.stepSim([idle]); tick++; }
        for (let i = 0; i < 120; i++, tick++) debug.stepSim([idle]);
        debug.knockOut(1);
        while (rr.getMatchState().result === null && tick < 2400) { debug.stepSim([idle]); tick++; }
        const end = { result: rr.getMatchState().result, phase: debug.getPhase(), tick: debug.getSimTick(), hash: debug.hashSim() };
        debug.stepSim([{ x: 0, y: 0, buttons: CONFIRM }]);
        debug.stepSim([idle]);
        end.afterRematch = debug.getPhase();
        end.scores = rr.getSession().players.map((p) => p.score);
        return end;
    };
    results.endA = playToResult();
    results.endB = playToResult();

    debug.setSimPaused(false);
    return results;
}

(async () => {
    if (!fs.existsSync(path.join(buildDir, "index.html"))) {
        console.error(`no index.html in ${buildDir}: run npm run build:test first`);
        process.exit(1);
    }
    const server = await serve(buildDir);
    const url = `http://127.0.0.1:${server.address().port}/?mm=off` + (renderer === "webgl" ? "&renderer=webgl" : "");
    const browser = await chromium.launch({ args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader",
        "--enable-unsafe-webgpu", "--enable-features=Vulkan", "--use-webgpu-adapter=swiftshader"] });
    const failures = [];
    const check = (ok, message) => { if (!ok) failures.push(message); };
    try {
        const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
        page.on("pageerror", (e) => failures.push(`page error: ${e.message}`));
        await page.goto(url, { waitUntil: "load" });
        await page.waitForTimeout(8000);
        /* A key press leaves the title screen and makes the keyboard player 1. */
        await page.keyboard.press("Enter");
        await page.waitForTimeout(2000);

        const r = await page.evaluate(checkInPage, ticks);
        console.log(`snapshot: ${r.snapshotBytes} bytes`);
        console.log(`two sessions from one seed: ${r.sessionStart ? "same bytes" : "DIFFERENT bytes"}`);
        check(r.sessionStart, "two sessions from the same seed start differently");
        console.log(`save, restore, save: ${r.roundTrip ? "same bytes" : "DIFFERENT bytes"}`);
        check(r.roundTrip, "a restored snapshot saves different bytes");
        console.log(`phase after the menu presses: ${r.phaseAfterMenus}`);
        check(r.phaseAfterMenus === "Battle", `the menu presses did not reach a game (phase ${r.phaseAfterMenus})`);
        console.log(`pause: ${r.phaseInPause} after the pause press, frozen while paused: ${r.stillInPause}, ${r.phaseAfterResume} after the second press`);
        check(r.phaseInPause === "Paused" && r.stillInPause && r.phaseAfterResume === "Battle", "pause: expected Paused with the players frozen, then Battle after the second press");
        console.log(`replay of ${ticks} ticks: ${r.replayDivergedAt < 0 ? "same hash on every tick" : `diverged at tick ${r.replayDivergedAt}`}`);
        check(r.replayDivergedAt < 0, `replay diverged at tick ${r.replayDivergedAt}`);
        r.rollbacks.forEach((b) => {
            console.log(`rollback from tick ${b.split}: ${b.hash === b.straight ? "same" : "DIFFERENT"} final hash (${b.hash} vs ${b.straight})`);
            check(b.hash === b.straight, `rollback from tick ${b.split} ends on a different hash`);
        });
        console.log(`players at the end: ${JSON.stringify(r.playersAtEnd)}`);
        check(r.combat, "no player lost health, so the run did not cover combat");
        console.log(`game end: ${JSON.stringify(r.endA)}, again: ${JSON.stringify(r.endB)}`);
        check(r.endA.result === 0 && r.endA.phase === "PostGame", `game end: expected player 1 to win into the post-game menu, got ${JSON.stringify(r.endA)}`);
        check(r.endA.tick === r.endB.tick && r.endA.hash === r.endB.hash, "game end: the two runs decided the result differently");
        check(r.endA.afterRematch === "Battle" && r.endA.scores[0] === 1, `rematch: expected the next game with player 1 on 1 win, got ${JSON.stringify(r.endA)}`);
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
