#!/usr/bin/env node
/*
 * Moveset check for a test build (npm run build:test): serves BUILD_DIR in headless Chromium, starts a two-player
 * session through window.rooftopRampage.debug, steps the simulation itself, and plays each gunman move on player 1,
 * each in a new game, from a fixed spot 0.5 units in front of player 2. For each move it prints the sprite cells the move plays (the
 * simulation's animation frame, tick by tick, with repeats collapsed) and the damage each player took, and checks:
 *   - each input starts the expected move (light, medium and heavy, neutral, up and down, grounded and airborne);
 *   - a grounded shot draws the gun (cells 251-255), fires, holsters (255-251) and returns to idle;
 *   - grounded shots hit player 2 (airborne ones fire from jump height, over a standing player);
 *   - the down + medium launcher's super armor: a jab from player 2 during its startup deals its damage once, with
 *     no hitstun (cell 125 never shows), and the launcher still lands; the same jab interrupts a neutral medium.
 *
 * Usage: node tools/moveset-check.js [BUILD_DIR=dist-test]
 *   npm run build:test && npm run moveset
 *
 * Exits 1 on a failed check or a page error. Needs Playwright's Chromium: `npx playwright-core install chromium`.
 */
const fs = require("fs");
const path = require("path");
const { chromium } = require("playwright-core");
const { serve } = require("./static-server");

const buildDir = path.resolve(process.argv[2] || "dist-test");

/* Runs in the page: plays each move and returns its cells and damage. */
function movesInPage() {
    const rr = window.rooftopRampage;
    const debug = rr.debug;
    const CONFIRM = 64, JUMP = 1, LIGHT = 4, MEDIUM = 8, HEAVY = 16;
    const idle = { x: 0, y: 0, buttons: 0 };
    const out = { moves: {}, phases: [] };
    debug.setSimPaused(true);
    /* A fresh two-player game, confirmed through the menus, so every move starts at full health. */
    const startBattle = () => {
        debug.beginSession(2, 7);
        for (let i = 0; i < 400 && debug.getPhase() !== "Battle"; i++) {
            const buttons = i % 10 === 5 ? CONFIRM : 0;
            debug.stepSim([{ x: 0, y: 0, buttons }, { x: 0, y: 0, buttons }]);
        }
        out.phases.push(debug.getPhase());
        for (let i = 0; i < 240; i++) debug.stepSim([idle, idle]);
    };
    const frame = (i) => debug.getPlayerViews()[i].simFrame;
    const players = () => rr.getMatchState().players;
    /* Starts a game, places the players, turns player 2 to face player 1, runs PREP, then holds INPUT on player 1 for HOLD ticks,
       with player 2 pressing P2_INPUT on tick P2_AT, for 150 ticks. */
    const play = (name, input, { hold = 3, p2Input = idle, p2At = -1, prep = null } = {}) => {
        startBattle();
        debug.placePlayer(0, -3);
        debug.placePlayer(1, -2.5);
        for (let i = 0; i < 60; i++) debug.stepSim([idle, idle]);
        for (let i = 0; i < 2; i++) debug.stepSim([idle, { x: -127, y: 0, buttons: 0 }]);
        for (let i = 0; i < 20; i++) debug.stepSim([idle, idle]);
        if (prep) prep();
        const [h1, h2] = players().map((p) => p.health);
        const cells = [];
        for (let t = 0; t < 150; t++) {
            debug.stepSim([t < hold ? input : idle, t === p2At ? p2Input : idle]);
            const c = frame(0);
            if (cells[cells.length - 1] !== c) cells.push(c);
        }
        const [e1, e2] = players().map((p) => p.health);
        out.moves[name] = { cells, p1Damage: h1 - e1, p2Damage: h2 - e2 };
    };
    const jump = () => {
        for (let i = 0; i < 11; i++) debug.stepSim([{ x: 0, y: 0, buttons: JUMP }, idle]);
    };
    play("light", { x: 0, y: 0, buttons: LIGHT }, { hold: 2 });
    play("medium", { x: 0, y: 0, buttons: MEDIUM });
    play("up + medium", { x: 0, y: 127, buttons: MEDIUM });
    play("down + medium", { x: 0, y: -127, buttons: MEDIUM });
    play("heavy", { x: 0, y: 0, buttons: HEAVY });
    play("up + heavy", { x: 0, y: 127, buttons: HEAVY });
    play("down + heavy", { x: 0, y: -127, buttons: HEAVY });
    play("air light", { x: 0, y: 0, buttons: LIGHT }, { prep: jump });
    play("air medium", { x: 0, y: 0, buttons: MEDIUM }, { prep: jump });
    play("air heavy", { x: 0, y: 0, buttons: HEAVY }, { prep: jump });
    play("air up + heavy", { x: 0, y: 127, buttons: HEAVY }, { prep: jump });
    play("air down + heavy", { x: 0, y: -127, buttons: HEAVY }, { prep: jump });
    play("down + medium, jabbed", { x: 0, y: -127, buttons: MEDIUM }, { p2Input: { x: 0, y: 0, buttons: LIGHT }, p2At: 0 });
    play("medium, jabbed", { x: 0, y: 0, buttons: MEDIUM }, { p2Input: { x: 0, y: 0, buttons: LIGHT }, p2At: 0 });
    return out;
}

const range = (from, to) => {
    const step = from <= to ? 1 : -1;
    const cells = [];
    for (let c = from; c !== to + step; c += step) cells.push(c);
    return cells;
};
const startsWith = (cells, prefix) => prefix.every((c, i) => cells[i] === c);
/* Draw, shot frames FROM-TO, holster, idle. */
const groundedShot = (from, to) => [...range(251, 255), ...range(from, to), ...range(255, 251), 0];

(async () => {
    if (!fs.existsSync(path.join(buildDir, "index.html"))) {
        console.error(`no index.html in ${buildDir}: run npm run build:test first`);
        process.exit(1);
    }
    const server = await serve(buildDir);
    const url = `http://127.0.0.1:${server.address().port}/?renderer=webgl`;
    const browser = await chromium.launch({ args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"] });
    const failures = [];
    const check = (ok, message) => { if (!ok) failures.push(message); };
    try {
        const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
        page.on("pageerror", (e) => failures.push(`page error: ${e.message}`));
        await page.goto(url, { waitUntil: "load" });
        await page.waitForTimeout(8000);
        const r = await page.evaluate(movesInPage);
        check(r.phases.every((phase) => phase === "Battle"), `a session did not reach a game (phases ${r.phases.join(", ")})`);
        const expected = {
            "light": { start: [79] },
            "medium": { start: [115] },
            "up + medium": { start: [115] },
            "down + medium": { start: range(109, 114) },
            "heavy": { start: groundedShot(188, 199), hits: true },
            "up + heavy": { start: groundedShot(200, 211) },
            "down + heavy": { start: groundedShot(188, 199), hits: true },
            "air light": { start: [49] },
            "air medium": { start: [58] },
            "air heavy": { start: range(212, 223) },
            "air up + heavy": { start: range(224, 235) },
            "air down + heavy": { start: range(236, 247) }
        };
        for (const [name, move] of Object.entries(r.moves)) {
            console.log(`${name}: cells ${move.cells.join(",")}; player 1 took ${move.p1Damage}, player 2 took ${move.p2Damage}`);
            const want = expected[name];
            if (!want) continue;
            check(startsWith(move.cells, want.start), `${name}: expected cells starting ${want.start.join(",")}, got ${move.cells.join(",")}`);
            if (want.hits) check(move.p2Damage > 0, `${name}: expected a hit on player 2`);
        }
        const armored = r.moves["down + medium, jabbed"];
        check(armored.p1Damage === 500 && !armored.cells.includes(125) && armored.p2Damage > 0,
            `super armor: expected the launcher to take the jab's 500 once without hitstun and still land, got ${JSON.stringify(armored)}`);
        const plain = r.moves["medium, jabbed"];
        check(plain.cells.includes(125), `no armor: expected the jab to interrupt a neutral medium, got ${JSON.stringify(plain)}`);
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
