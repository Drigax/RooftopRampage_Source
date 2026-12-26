#!/usr/bin/env node
/*
 * Moveset check for a test build (npm run build:test): serves BUILD_DIR in headless Chromium, starts a two-player
 * session through window.rooftopRampage.debug, steps the simulation itself, and plays each gunman move on player 1,
 * each in a new game, from a fixed spot 0.5 units in front of player 2. For each move it prints the sprite cells the move plays (the
 * simulation's animation frame, tick by tick, with repeats collapsed) and the damage each player took, and checks:
 *   - each input starts the expected move (light, medium and heavy, neutral, up and down, grounded and airborne);
 *   - a grounded shot draws the gun (cells 251-255), fires, holsters (255-251) and returns to idle;
 *   - grounded shots hit player 2 (airborne ones fire from jump height, over a standing player);
 *   - a bullet travels: a neutral heavy fired from 4 units away lands 10-16 ticks after the bullet appears, and the
 *     bullet is gone once it hits; a snapshot saved with the bullet in flight and restored replays to the same hash;
 *   - the down + medium launcher's super armor: a jab from player 2 during its startup deals its damage once, with
 *     no hitstun (cell 125 never shows), and the launcher still lands; the same jab interrupts a neutral medium. The
 *     armor holds from the first tick: a launcher started the tick before a jab lands takes it on cell 109;
 *   - the launcher as anti-air: timed to player 2's jump peak, it hits once, above the grounded ray's 0.92 reach,
 *     with player 2 0, 0.75 and 1.15 units ahead; it misses a grounded player 2 1 unit ahead;
 *
 *   - the air spin kick (medium) leaves momentum alone: it rises as far as the air light kick;
 *   - the getup attack near a wall: an opponent stopped by the wall 3.5 units from the attacker (at least 75% of the
 *     4-unit separation) stays against that wall; one stopped 1 unit away moves 4 units to the attacker's other side;
 *   - knockback: no move leaves player 2 standing on the floor with knockback still pushing it down;
 *   - ammo and reload: six shots empty the gun; the next heavy press reloads in place; a dash cancels the reload and
 *     keeps its progress, which holds while cancelled; another heavy press resumes it, and it refills six bullets.
 *   - the HUD reload panel: over 12 frames of a reload, its hopping letters reach above the panel in some frame and
 *     keep about the same count of dark pixels in every frame (within 15%), so no letter is clipped.
 *   - the armor cue: two ticks into a launcher, player 1 is armored on cell 109 and its sprite is tinted gold.
 *   - the lean-back dodge (grounded down + dash): 24 ticks in place, invulnerable for the first 14; a jab 6 ticks in
 *     misses and one 18 ticks in lands.
 *   - the wall run: invulnerable on the wall; a jump held from before the run does not flip; running out of speed,
 *     away, or a fresh jump press flips off, invulnerable; letting go of the stick drops into the fall, hittable; light
 *     in the flip-off's first ticks is ignored, and from its 6th tick ends it in the jump kick.
 *   - the invulnerability flash: during a lean-back dodge and a dash the sprite alternates brightened and plain frames.
 * It also saves SHOT_DIR/armor.png, a frame of that launcher, SHOT_DIR/bullet.png, a frame with a bullet 6 ticks into its flight, and SHOT_DIR/reload.png, a frame
 * with the reload meter about half full, and SHOT_DIR/lean.png, a frame of the lean-back dodge.
 *
 * Usage: node tools/moveset-check.js [BUILD_DIR=dist-test] [SHOT_DIR=smoke-shots]
 *   npm run build:test && npm run moveset
 *
 * Exits 1 on a failed check or a page error. Needs Playwright's Chromium: `npx playwright-core install chromium`.
 */
const fs = require("fs");
const path = require("path");
const { chromium } = require("playwright-core");
const { serve } = require("./static-server");

const buildDir = path.resolve(process.argv[2] || "dist-test");
const shotDir = path.resolve(process.argv[3] || "smoke-shots");

/* Runs in the page: plays each move and returns its cells and damage. */
function movesInPage() {
    const rr = window.rooftopRampage;
    const debug = rr.debug;
    const CONFIRM = 64, JUMP = 1, DASH = 2, LIGHT = 4, MEDIUM = 8, HEAVY = 16;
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
    const play = (name, input, { hold = 3, p1At = 0, p2Input = idle, p2At = -1, p2Hold = 1, p2X = -2.5, prep = null } = {}) => {
        startBattle();
        debug.placePlayer(0, -3);
        debug.placePlayer(1, p2X);
        for (let i = 0; i < 60; i++) debug.stepSim([idle, idle]);
        for (let i = 0; i < 2; i++) debug.stepSim([idle, { x: -127, y: 0, buttons: 0 }]);
        for (let i = 0; i < 20; i++) debug.stepSim([idle, idle]);
        if (prep) prep();
        const [h1, h2] = players().map((p) => p.health);
        const cells = [];
        let groundedFall = false;
        const y0 = debug.getPlayerViews()[0].simY;
        let rise = 0;
        let y25 = y0;
        let p1HitTick = -1, p1HitCell = -1, p2HitTick = -1, p2HitY = 0, p2Rise = 0, gap = 0;
        const p2Ys = [];
        const p2y0 = debug.getPlayerViews()[1].simY, p2x0 = debug.getPlayerViews()[1].simX - debug.getPlayerViews()[0].simX;
        for (let t = 0; t < 150; t++) {
            debug.stepSim([t >= p1At && t < p1At + hold ? input : idle, t >= p2At && t < p2At + p2Hold ? p2Input : idle]);
            const c = frame(0);
            if (cells[cells.length - 1] !== c) cells.push(c);
            const health = players().map((p) => p.health);
            if (p1HitTick < 0 && health[0] < h1) { p1HitTick = t; p1HitCell = c; }
            const [w1, w2] = debug.getPlayerViews();
            p2Ys.push(w2.simY - p2y0);
            if (p2HitTick < 0) p2Rise = Math.max(p2Rise, w2.simY - p2y0);
            /* A hit lands a tick after it is found, and player 1 steps first, so the attack saw player 2 where it stood two ticks before the damage. */
            if (p2HitTick < 0 && health[1] < h2) { p2HitTick = t; p2HitY = p2Ys[Math.max(0, t - 2)]; gap = w2.simX - w1.simX; }
            const v2 = debug.getPlayerViews()[1];
            if (v2.grounded && v2.knockback.y < 0) groundedFall = true;
            rise = Math.max(rise, debug.getPlayerViews()[0].simY - y0);
            if (t === 25) y25 = debug.getPlayerViews()[0].simY;
        }
        const [e1, e2] = players().map((p) => p.health);
        out.moves[name] = { cells, p1Damage: h1 - e1, p2Damage: h2 - e2, groundedFall, rise, drop: y0 - y25, p1HitTick, p1HitCell, p2HitTick, p2HitY, p2Rise, gap, startGap: p2x0 };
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
    play("air up + medium", { x: 0, y: 127, buttons: MEDIUM }, { prep: jump });
    play("air down + medium", { x: 0, y: -127, buttons: MEDIUM }, { prep: jump });
    play("air heavy", { x: 0, y: 0, buttons: HEAVY }, { prep: jump });
    play("air up + heavy", { x: 0, y: 127, buttons: HEAVY }, { prep: jump });
    play("air down + heavy", { x: 0, y: -127, buttons: HEAVY }, { prep: jump });
    play("down + medium, jabbed", { x: 0, y: -127, buttons: MEDIUM }, { p2Input: { x: 0, y: 0, buttons: LIGHT }, p2At: 0 });
    /* Frame-one armor: the tick player 2's jab lands on an idle player 1, then the launcher started on the tick before it. */
    play("jab on idle", idle, { p2Input: { x: 0, y: 0, buttons: LIGHT }, p2At: 0 });
    const jabLands = out.moves["jab on idle"].p1HitTick;
    play("down + medium on the jab's landing tick", { x: 0, y: -127, buttons: MEDIUM },
        { p1At: jabLands - 1, p2Input: { x: 0, y: 0, buttons: LIGHT }, p2At: 0 });
    /* Anti-air: player 2 jumps (measured first with player 1 idle) and player 1 launches so that cell 111, 6 ticks into
       the launcher, starts the tick after the jump's peak, when player 1, stepping first, sees player 2 at the peak. Player 2 starts 0, 0.75 and 1.15 units ahead after turning to face
       player 1 (turning walks it 0.25 closer). A grounded player 2 1 unit ahead stays out of reach. */
    const JUMP_HOLD = 11;
    const jumpOnly = { x: 0, y: 0, buttons: JUMP };
    out.jumpPeakTick = out.jumpPeak = -1;
    {
        startBattle();
        debug.placePlayer(0, -3);
        debug.placePlayer(1, -1);
        for (let i = 0; i < 82; i++) debug.stepSim([idle, idle]);
        const y0 = debug.getPlayerViews()[1].simY;
        let best = 0;
        for (let t = 0; t < 60; t++) {
            debug.stepSim([idle, t < JUMP_HOLD ? jumpOnly : idle]);
            const rise = debug.getPlayerViews()[1].simY - y0;
            if (rise > best) { best = rise; out.jumpPeakTick = t; out.jumpPeak = rise; }
        }
    }
    out.antiAirGaps = [0, 0.75, 1.15];
    out.antiAirGaps.forEach((gap) => play(`down + medium, anti-air ${gap} ahead`, { x: 0, y: -127, buttons: MEDIUM },
        { p1At: out.jumpPeakTick - 5, p2Input: jumpOnly, p2At: 0, p2Hold: JUMP_HOLD, p2X: -3 + gap + 0.25 }));
    play("down + medium, grounded 1 ahead", { x: 0, y: -127, buttons: MEDIUM }, { p2X: -1.75 });
    /* Bullet flight: player 2 stands 4 units away; records the ticks the bullet appears and the hit lands. */
    {
        startBattle();
        debug.placePlayer(0, -3);
        debug.placePlayer(1, 1);
        for (let i = 0; i < 60; i++) debug.stepSim([idle, idle]);
        for (let i = 0; i < 2; i++) debug.stepSim([idle, { x: -127, y: 0, buttons: 0 }]);
        for (let i = 0; i < 20; i++) debug.stepSim([idle, idle]);
        const h2 = players()[1].health;
        const flight = { fired: -1, hit: -1, bulletsAfter: -1, hash: 0, rollbackHash: 0 };
        let saved = null;
        for (let t = 0; t < 150; t++) {
            debug.stepSim([t < 3 ? { x: 0, y: 0, buttons: HEAVY } : idle, idle]);
            if (flight.fired < 0 && debug.getPlayerViews()[0].projectiles.length > 0) {
                flight.fired = t;
                saved = { t, bytes: debug.saveSim() };
            }
            if (flight.hit < 0 && players()[1].health < h2) {
                flight.hit = t;
                flight.bulletsAfter = debug.getPlayerViews()[0].projectiles.length;
            }
        }
        flight.hash = debug.hashSim();
        if (saved) {
            debug.loadSim(saved.bytes);
            for (let t = saved.t + 1; t < 150; t++) debug.stepSim([idle, idle]);
            flight.rollbackHash = debug.hashSim();
        }
        out.flight = flight;
        out.flightSnapshot = saved ? { t: saved.t, bytes: saved.bytes } : null;
    }
    /* Ammo and reload: player 2 stands 6 units away. */
    {
        startBattle();
        debug.placePlayer(0, -3);
        debug.placePlayer(1, 3);
        for (let i = 0; i < 60; i++) debug.stepSim([idle, idle]);
        const view = () => debug.getPlayerViews()[0];
        const press = (buttons, ticks) => {
            for (let t = 0; t < ticks; t++) debug.stepSim([t < 3 ? { x: 0, y: 0, buttons } : idle, idle]);
        };
        const reload = { ammoStart: view().ammo, ammoAfterSix: -1, reloadingOnSeventh: false, ammoOnSeventh: -1,
            progressAtDash: -1, reloadingAfterDash: true, progressAfterWait: -1, reloadingOnResume: false,
            ammoAfterReload: -1, progressAfterReload: -1 };
        for (let i = 0; i < 6; i++) press(HEAVY, 80);
        reload.ammoAfterSix = view().ammo;
        press(HEAVY, 4);
        reload.reloadingOnSeventh = view().reloading;
        reload.ammoOnSeventh = view().ammo;
        press(0, 41);
        reload.progressAtDash = view().reloadProgress;
        press(2, 3);
        reload.reloadingAfterDash = view().reloading;
        press(0, 60);
        reload.progressAfterWait = view().reloadProgress;
        out.reloadSnapshot = debug.saveSim();
        press(HEAVY, 4);
        reload.reloadingOnResume = view().reloading;
        press(0, 120);
        reload.ammoAfterReload = view().ammo;
        reload.progressAfterReload = view().reloadProgress;
        out.reload = reload;
    }
    /* Getup near a wall: player 2 gets up GAP units from player 1, which stands against the right wall. */
    const getupNearWall = (gap) => {
        startBattle();
        debug.placePlayer(0, 100);
        for (let i = 0; i < 5; i++) debug.stepSim([idle, idle]);
        const wallX = players()[0].x;
        debug.placePlayer(1, wallX - gap);
        for (let i = 0; i < 5; i++) debug.stepSim([idle, idle]);
        debug.knockOut(1);
        for (let i = 0; i < 600; i++) debug.stepSim([idle, idle]);
        const [p1, p2] = players();
        return { gap, wallX, p1x: p1.x, p2x: p2.x, separation: Math.abs(p1.x - p2.x), sameSide: p1.x > p2.x };
    };
    out.getupWall = [getupNearWall(3.5), getupNearWall(1)];
    /* Lean-back dodge: player 2's jab lands 6 ticks into the lean (invulnerable) or 18 ticks in (rising, hittable). */
    const leanInput = { x: 0, y: -127, buttons: DASH };
    play("down + dash, jabbed 6 ticks in", leanInput, { hold: 2, p1At: jabLands - 6, p2Input: { x: 0, y: 0, buttons: LIGHT }, p2At: 0 });
    play("down + dash, jabbed 18 ticks in", leanInput, { hold: 2, p1At: jabLands - 18, p2Input: { x: 0, y: 0, buttons: LIGHT }, p2At: 0 });
    {
        startBattle();
        debug.placePlayer(0, -3);
        debug.placePlayer(1, 3);
        for (let i = 0; i < 30; i++) debug.stepSim([idle, idle]);
        const x0 = debug.getPlayerViews()[0].simX;
        let leanTicks = 0, invulnerable = 0;
        for (let t = 0; t < 40; t++) {
            debug.stepSim([t < 2 ? leanInput : idle, idle]);
            const v = debug.getPlayerViews()[0];
            if (v.leaning) { leanTicks++; if (!v.canBeHit) invulnerable++; }
        }
        out.lean = { leanTicks, invulnerable, moved: debug.getPlayerViews()[0].simX - x0 };
    }
    /* Wall run: player 1 jumps at the left wall holding toward it. SCRIPT gives the input for each tick of the run
       (counted from its first tick), or null to keep holding jump and toward the wall. Only the first run and flip are
       measured: a held jump jumps again after landing. */
    const wallRun = (script) => {
        startBattle();
        debug.placePlayer(0, -100);
        debug.placePlayer(1, 3);
        for (let i = 0; i < 30; i++) debug.stepSim([idle, idle]);
        for (let i = 0; i < 3; i++) debug.stepSim([{ x: -127, y: 0, buttons: 0 }, idle]);
        const hold = { x: -127, y: 0, buttons: JUMP };
        const log = [];
        let runStart = -1;
        for (let t = 0; t < 100; t++) {
            const input = runStart >= 0 ? (script(t - runStart) || hold) : hold;
            debug.stepSim([input, idle]);
            const v = debug.getPlayerViews()[0];
            if (runStart < 0 && v.wallRunning) runStart = t;
            log.push({ s: v.wallRunning ? "run" : v.flippingOff ? "flip" : "other", hit: v.canBeHit, cell: v.simFrame });
        }
        const states = log.map((e) => e.s);
        const firstFlip = states.indexOf("flip");
        const afterRun = states.findIndex((s, i) => i > runStart && s !== "run");
        return {
            runStart, runTicks: afterRun >= 0 ? afterRun - runStart : -1, flipTicks: firstFlip >= 0 ? Math.max(0, log.slice(firstFlip).findIndex((e) => e.s !== "flip")) : 0,
            hittableOnWall: log.filter((e) => e.s !== "other" && e.hit).length,
            afterRun: afterRun >= 0 ? log[afterRun] : null,
            afterFlip: firstFlip >= 0 ? log.slice(firstFlip).find((e) => e.s !== "flip") || null : null,
            flipLasted: firstFlip >= 0 ? log.slice(firstFlip).findIndex((e) => e.s !== "flip") : -1
        };
    };
    out.wallRun = {
        hold: wallRun(() => null),
        release: wallRun((i) => i >= 5 ? idle : null),
        away: wallRun((i) => i >= 5 ? { x: 127, y: 0, buttons: 0 } : null),
        jump: wallRun((i) => i >= 5 && i < 7 ? { x: -127, y: 0, buttons: 0 } : i >= 7 ? { x: -127, y: 0, buttons: JUMP } : null),
        awayEarlyLight: wallRun((i) => i === 5 ? { x: 127, y: 0, buttons: 0 } : i > 5 && i < 9 ? { x: 0, y: 0, buttons: LIGHT } : i >= 5 ? idle : null),
        awayLateLight: wallRun((i) => i === 5 ? { x: 127, y: 0, buttons: 0 } : i >= 13 && i < 16 ? { x: 0, y: 0, buttons: LIGHT } : i >= 5 ? idle : null)
    };
    play("medium, jabbed", { x: 0, y: 0, buttons: MEDIUM }, { p2Input: { x: 0, y: 0, buttons: LIGHT }, p2At: 0 });
    return out;
}

/* Runs in the page: finds player 1's reload panel in each PNG FRAME (base64) by its brown and yellow, and counts
   the dark letter pixels above its top border and in all, over the panel's columns. */
async function reloadPanelInPage(frames) {
    const load = (src) => new Promise((ok) => { const i = new Image(); i.onload = () => ok(i); i.src = "data:image/png;base64," + src; });
    const near = (d, i, r, g, b) => Math.abs(d[i] - r) < 16 && Math.abs(d[i + 1] - g) < 16 && Math.abs(d[i + 2] - b) < 16;
    const result = { found: false, box: null, above: [], letters: [], maxAbove: 0, minLetters: Infinity, maxLetters: 0 };
    for (const frame of frames) {
        const img = await load(frame);
        const c = document.createElement("canvas");
        c.width = img.width; c.height = img.height;
        const ctx = c.getContext("2d");
        ctx.drawImage(img, 0, 0);
        const d = ctx.getImageData(0, 0, c.width, c.height).data;
        let minX = Infinity, maxX = -1, minY = Infinity, maxY = -1;
        for (let y = 0; y < c.height * 0.7; y++) {
            for (let x = 0; x < c.width / 2; x++) {
                const i = (y * c.width + x) * 4;
                if (near(d, i, 0x4a, 0x2e, 0x14) || near(d, i, 0xf2, 0xc2, 0x30)) {
                    minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y);
                }
            }
        }
        if (maxX < 0) continue;
        result.found = true;
        result.box = { minX, maxX, minY, maxY };
        const dark = (x, y) => { const i = (y * c.width + x) * 4; return d[i] < 50 && d[i + 1] < 50 && d[i + 2] < 50; };
        let above = 0, letters = 0;
        for (let x = minX; x <= maxX; x++) {
            for (let y = minY - 14; y < minY - 2; y++) if (dark(x, y)) above++;
            for (let y = minY; y <= maxY; y++) if (dark(x, y)) letters++;
        }
        result.above.push(above);
        result.letters.push(letters + above);
        result.maxAbove = Math.max(result.maxAbove, above);
        result.minLetters = Math.min(result.minLetters, letters + above);
        result.maxLetters = Math.max(result.maxLetters, letters + above);
    }
    return result;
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
    const url = `http://127.0.0.1:${server.address().port}/?renderer=webgl&mm=off`;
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
            "up + heavy": { start: groundedShot(202, 211) },
            "down + heavy": { start: groundedShot(188, 199), hits: true },
            "air light": { start: [49] },
            "air medium": { start: range(115, 124) },
            "air up + medium": { start: [49, 50] },
            "air down + medium": { start: [58] },
            "air heavy": { start: range(212, 223) },
            "air up + heavy": { start: range(226, 235) },
            "air down + heavy": { start: range(238, 247) }
        };
        for (const [name, move] of Object.entries(r.moves)) {
            console.log(`${name}: cells ${move.cells.join(",")}; player 1 took ${move.p1Damage}, player 2 took ${move.p2Damage}; rose ${move.rise.toFixed(2)}, dropped ${move.drop.toFixed(2)} by tick 25`);
            const want = expected[name];
            if (!want) continue;
            check(startsWith(move.cells, want.start), `${name}: expected cells starting ${want.start.join(",")}, got ${move.cells.join(",")}`);
            if (want.hits) check(move.p2Damage > 0, `${name}: expected a hit on player 2`);
            check(!move.groundedFall, `${name}: player 2 stood on the floor with downward knockback left`);
        }
        const armored = r.moves["down + medium, jabbed"];
        check(armored.p1Damage === 500 && !armored.cells.includes(125) && armored.p2Damage > 0,
            `super armor: expected the launcher to take the jab's 500 once without hitstun and still land, got ${JSON.stringify(armored)}`);
        const first = r.moves["down + medium on the jab's landing tick"], jab = r.moves["jab on idle"];
        check(jab.p1HitTick > 0 && first.p1Damage === 500 && first.p1HitCell === 109 && !first.cells.includes(125) && first.p2Damage > 0,
            `frame-one armor: expected the launcher started a tick before the jab lands (tick ${jab.p1HitTick}) to take it on cell 109 without hitstun and still land, got ${JSON.stringify(first)}`);
        console.log(`player 2's jump peaks ${r.jumpPeak.toFixed(2)} above the floor on tick ${r.jumpPeakTick}`);
        r.antiAirGaps.forEach((gap) => {
            const aa = r.moves[`down + medium, anti-air ${gap} ahead`];
            console.log(`anti-air ${gap} ahead: player 2 hit on tick ${aa.p2HitTick}, ${aa.gap.toFixed(2)} ahead and ${aa.p2HitY.toFixed(2)} up when the hit was found, took ${aa.p2Damage}`);
            check(aa.p2Damage === 1000 && aa.p2HitY > 0.92 && Math.abs(aa.gap - gap) < 0.05,
                `anti-air ${gap} ahead: expected one launcher hit on player 2 above the grounded ray's 0.92 reach, got ${JSON.stringify(aa)}`);
        });
        const groundedFar = r.moves["down + medium, grounded 1 ahead"];
        check(groundedFar.p2Damage === 0, `anti-air: expected the launcher to miss a grounded player 2 1 unit ahead, got ${JSON.stringify(groundedFar)}`);
        const f = r.flight;
        console.log(`bullet flight: fired on tick ${f.fired}, hit on tick ${f.hit}, ${f.bulletsAfter} bullets left after the hit; final hash ${f.hash}, after rollback ${f.rollbackHash}`);
        check(f.hash === f.rollbackHash, `bullet flight: a rollback with the bullet in flight ends on hash ${f.rollbackHash}, expected ${f.hash}`);
        check(f.fired >= 0 && f.hit - f.fired >= 10 && f.hit - f.fired <= 16 && f.bulletsAfter === 0,
            `bullet flight: expected a hit 10-16 ticks after the bullet appears and no bullet left, got ${JSON.stringify(f)}`);
        if (r.flightSnapshot) {
            const bullets = await page.evaluate((snapshot) => {
                const debug = window.rooftopRampage.debug;
                debug.loadSim(snapshot.bytes);
                for (let t = 0; t < 5; t++) debug.stepSim([{ x: 0, y: 0, buttons: 0 }, { x: 0, y: 0, buttons: 0 }]);
                return debug.getPlayerViews()[0].projectiles;
            }, r.flightSnapshot);
            await page.waitForTimeout(500);
            fs.mkdirSync(shotDir, { recursive: true });
            await page.screenshot({ path: path.join(shotDir, "bullet.png") });
            console.log(`bullet screenshot: ${path.join(shotDir, "bullet.png")}, bullets ${JSON.stringify(bullets)}`);
        }
        /* Armor cue: two ticks into a launcher, the sprite is armored and drawn tinted. */
        const armorView = await page.evaluate(() => {
            const debug = window.rooftopRampage.debug;
            const idle = { x: 0, y: 0, buttons: 0 };
            debug.beginSession(2, 7);
            for (let i = 0; i < 400 && debug.getPhase() !== "Battle"; i++) { const b = { x: 0, y: 0, buttons: i % 10 === 5 ? 64 : 0 }; debug.stepSim([b, b]); }
            for (let i = 0; i < 240; i++) debug.stepSim([idle, idle]);
            debug.placePlayer(0, -1);
            debug.placePlayer(1, 2);
            for (let i = 0; i < 30; i++) debug.stepSim([idle, idle]);
            for (let i = 0; i < 2; i++) debug.stepSim([{ x: 0, y: -127, buttons: 8 }, idle]);
            return Object.assign(debug.getPlayerViews()[0], { phase: debug.getPhase() });
        });
        await page.waitForTimeout(300);
        const armorTint = (await page.evaluate(() => window.rooftopRampage.debug.getPlayerViews()[0])).tint;
        fs.mkdirSync(shotDir, { recursive: true });
        await page.screenshot({ path: path.join(shotDir, "armor.png") });
        console.log(`armor screenshot: ${path.join(shotDir, "armor.png")}, cell ${armorView.simFrame}, armored ${armorView.armored}, tint ${armorTint.map((c) => c.toFixed(2)).join(",")}`);
        check(armorView.armored && armorView.simFrame === 109 && armorTint[2] < 0.9,
            `armor cue: expected an armored launcher on cell 109 drawn with a gold tint, got ${JSON.stringify({ armored: armorView.armored, cell: armorView.simFrame, tint: armorTint, phase: armorView.phase, grounded: armorView.grounded })}`);
        /* Invulnerability flash: during a lean-back dodge, sampled over real frames, the sprite is drawn brightened on some. */
        await page.evaluate(() => {
            const debug = window.rooftopRampage.debug;
            const idle = { x: 0, y: 0, buttons: 0 };
            debug.beginSession(2, 7);
            for (let i = 0; i < 400 && debug.getPhase() !== "Battle"; i++) { const b = { x: 0, y: 0, buttons: i % 10 === 5 ? 64 : 0 }; debug.stepSim([b, b]); }
            for (let i = 0; i < 240; i++) debug.stepSim([idle, idle]);
            debug.placePlayer(0, -1);
            debug.placePlayer(1, 2);
            for (let i = 0; i < 30; i++) debug.stepSim([idle, idle]);
            for (let i = 0; i < 4; i++) debug.stepSim([{ x: 0, y: -127, buttons: 2 }, idle]);
        });
        /* Player 1's tint on each of the next 24 rendered frames. */
        const sampleTints = () => page.evaluate(() => new Promise((resolve) => {
            const tints = [];
            const frame = () => {
                tints.push(window.rooftopRampage.debug.getPlayerViews()[0].tint[0]);
                if (tints.length < 24) requestAnimationFrame(frame); else resolve(tints);
            };
            requestAnimationFrame(frame);
        }));
        const flashTints = await sampleTints();
        await page.screenshot({ path: path.join(shotDir, "lean.png") });
        console.log(`invulnerability flash: tints ${flashTints.map((c) => c.toFixed(1)).join(",")}, screenshot ${path.join(shotDir, "lean.png")}`);
        check(flashTints.some((c) => c > 1.5) && flashTints.some((c) => c <= 1),
            `invulnerability flash: expected the lean-back dodge to alternate brightened and plain frames, got ${flashTints.join(",")}`);
        const dashState = await page.evaluate(() => {
            const debug = window.rooftopRampage.debug;
            const idle = { x: 0, y: 0, buttons: 0 };
            for (let i = 0; i < 60; i++) debug.stepSim([idle, idle]);
            for (let i = 0; i < 2; i++) debug.stepSim([{ x: 127, y: 0, buttons: 2 }, idle]);
            return debug.getPlayerViews()[0].canBeHit;
        });
        const dashTints = await sampleTints();
        console.log(`dash flash: unhittable ${!dashState}, tints ${dashTints.map((c) => c.toFixed(1)).join(",")}`);
        check(!dashState && dashTints.some((c) => c > 1.5) && dashTints.some((c) => c <= 1),
            `invulnerability flash: expected the dash to alternate brightened and plain frames, got ${JSON.stringify({ canBeHit: dashState, dashTints })}`);
        const rl = r.reload;
        console.log(`ammo and reload: ${JSON.stringify(rl)}`);
        check(rl.ammoStart === 6 && rl.ammoAfterSix === 0, `ammo: expected 6 bullets, empty after six shots, got ${JSON.stringify(rl)}`);
        check(rl.reloadingOnSeventh && rl.ammoOnSeventh === 0, `reload: expected the seventh press to reload, got ${JSON.stringify(rl)}`);
        check(!rl.reloadingAfterDash && rl.progressAtDash > 0.5 && rl.progressAfterWait >= rl.progressAtDash && rl.progressAfterWait < 1.5,
            `reload: expected a dash to cancel the reload and keep its progress, got ${JSON.stringify(rl)}`);
        check(rl.reloadingOnResume && rl.ammoAfterReload === 6 && rl.progressAfterReload === 0,
            `reload: expected another press to resume the reload and refill six bullets, got ${JSON.stringify(rl)}`);
        if (r.reloadSnapshot) {
            await page.evaluate((bytes) => {
                const debug = window.rooftopRampage.debug;
                debug.loadSim(bytes);
                debug.stepSim([{ x: 0, y: 0, buttons: 16 }, { x: 0, y: 0, buttons: 0 }]);
            }, r.reloadSnapshot);
            await page.waitForTimeout(500);
            await page.screenshot({ path: path.join(shotDir, "reload.png") });
            console.log(`reload screenshot: ${path.join(shotDir, "reload.png")}`);
            const frames = [];
            for (let i = 0; i < 12; i++) {
                frames.push((await page.screenshot()).toString("base64"));
                await page.waitForTimeout(37);
            }
            const panel = await page.evaluate(reloadPanelInPage, frames);
            console.log(`reload panel: ${JSON.stringify(panel)}`);
            check(panel.found && panel.maxAbove > 0, `reload panel: expected letters above the panel in some frame, got ${JSON.stringify(panel)}`);
            /* A letter crossing the panel's 2-pixel border loses those pixels into it, so the count moves by up to 15%;
               a clipped panel shows no letter above it at all. */
            check(panel.found && panel.minLetters >= panel.maxLetters * 0.85,
                `reload panel: expected every frame to show the whole word, got ${JSON.stringify(panel)}`);
        }
        const [far, near] = r.getupWall;
        console.log(`getup near a wall: ${JSON.stringify(r.getupWall)}`);
        check(far.sameSide && Math.abs(far.p1x - far.wallX) < 0.01 && far.separation >= 3,
            `getup near a wall: expected the opponent 3.5 units away to stay against the wall, got ${JSON.stringify(far)}`);
        check(!near.sameSide && Math.abs(near.separation - 4) < 0.01,
            `getup near a wall: expected the opponent 1 unit away to move 4 units to the other side, got ${JSON.stringify(near)}`);
        const leanEarly = r.moves["down + dash, jabbed 6 ticks in"], leanLate = r.moves["down + dash, jabbed 18 ticks in"];
        console.log(`lean-back dodge: ${JSON.stringify(r.lean)}, jabbed 6 ticks in: ${leanEarly.p1Damage}, 18 ticks in: ${leanLate.p1Damage}`);
        check(r.lean.leanTicks === 24 && r.lean.invulnerable === 14 && Math.abs(r.lean.moved) < 0.001,
            `lean-back dodge: expected 24 ticks leaning in place, invulnerable through its 14th tick, got ${JSON.stringify(r.lean)}`);
        check(leanEarly.p1Damage === 0, `lean-back dodge: expected a jab 6 ticks in to miss, got ${JSON.stringify(leanEarly)}`);
        check(leanLate.p1Damage === 500, `lean-back dodge: expected a jab 18 ticks in, while rising, to land, got ${JSON.stringify(leanLate)}`);
        const wr = r.wallRun;
        console.log(`wall run: ${JSON.stringify(wr)}`);
        check(wr.hold.runStart >= 0 && wr.hold.runTicks > 20 && wr.hold.hittableOnWall === 0 && wr.hold.flipTicks > 0 && wr.hold.afterFlip && wr.hold.afterFlip.hit,
            `wall run: expected a long invulnerable run (a jump held from before does not flip), an invulnerable flip-off when speed runs out, and a hittable fall after, got ${JSON.stringify(wr.hold)}`);
        check(wr.release.afterRun && wr.release.afterRun.s === "other" && wr.release.afterRun.hit && wr.release.flipTicks === 0,
            `wall run: expected letting go of the stick to drop into the fall with no flip, got ${JSON.stringify(wr.release)}`);
        check(wr.away.afterRun && wr.away.afterRun.s === "flip" && !wr.away.afterRun.hit,
            `wall run: expected away to flip off the wall, invulnerable, got ${JSON.stringify(wr.away)}`);
        check(wr.jump.afterRun && wr.jump.afterRun.s === "flip" && wr.jump.runTicks <= 9,
            `wall run: expected a fresh jump press to flip off the wall, got ${JSON.stringify(wr.jump)}`);
        check(wr.awayEarlyLight.flipLasted > 8 && wr.awayLateLight.flipLasted > 0 && wr.awayLateLight.flipLasted < wr.awayEarlyLight.flipLasted
            && wr.awayLateLight.afterFlip.cell >= 49 && wr.awayLateLight.afterFlip.cell <= 57,
            `wall run: expected light in the flip-off's first ticks to be ignored and light from its 6th tick to end it in the jump kick, got ${JSON.stringify({ early: wr.awayEarlyLight, late: wr.awayLateLight })}`);
        const spin = r.moves["air medium"], kick = r.moves["air light"];
        check(Math.abs(spin.rise - kick.rise) < 0.01, `air medium: expected the spin kick to rise as the air light kick does (${kick.rise.toFixed(2)}), got ${spin.rise.toFixed(2)}`);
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
