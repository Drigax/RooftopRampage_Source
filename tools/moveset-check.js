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
 *   - the standing shot cancels into the crouched shot: down + heavy held once its bullet is out, or tapped for one
 *     tick before it is out, fires the second bullet sooner than the standing shot could end.
 *   - ammo and reload: six shots empty the gun; the next heavy press reloads in place; a dash cancels the reload and
 *     keeps its progress, which holds while cancelled; another heavy press resumes it, and it refills six bullets.
 *   - the HUD reload panel: over 12 frames of a reload, its hopping letters reach above the panel in some frame and
 *     keep about the same count of dark pixels in every frame (within 15%), so no letter is clipped.
 *   - the armor cue: two ticks into a launcher, player 1 is armored on cell 109 and its sprite is tinted gold.
 *   - the lean-back dodge (grounded down + dash): 24 ticks in place, invulnerable for the first 14; a jab 6 ticks in
 *     misses and one 18 ticks in lands.
 *   - the wall run: invulnerable on the wall; a jump held from before the run does not flip; running out of speed,
 *     away, letting go of the stick, or a fresh jump press flips off, invulnerable; down drops into the fall, hittable;
 *     light in the flip-off's first ticks is ignored, and from its 12th tick ends it in the jump kick; left alone, the
 *     flip-off lasts 22 ticks and carries him about 2.2 units off the wall; left or right held in it picks the facing it
 *     ends in without ending it early, and with neither he keeps his facing.
 *   - the invulnerability flash: during a lean-back dodge and a dash the sprite alternates brightened and plain frames.
 *   - the blade dancer (player 1 picks her in character select, against a gunman): her kit and mannequin are built; jab,
 *     jab, front kick deal 1700; the blade weave pressed on time is a true combo (neutral path 3100, down path 2800) and
 *     a late continuation lets player 2 act in between; the counter takes a jab for nothing and ripostes for 1200, and
 *     ends a bullet with a riposte that misses a shooter 3 units away; the wall plant holds still for 90 ticks and starts
 *     with her facing away from the wall too, light starts the plant slash, jump leaps about 1.2 away and 1 up in 12
 *     ticks, a down-aimed plant slash lasts until she lands, away + dash dashes off it while a neutral dash does nothing, away drops her at once and down held drops her after 30 ticks; after an upward slash no
 *     heavy attack starts until she lands, a wall plant included, while the air kick still does, and one from the ground
 *     uses up the airtime's; down + dash in the air lands at once with 4 ticks of endlag; the aura
 *     slash fires one crescent from its 16th tick, which destroys a bullet and flies on; the spinning lunge lowers her
 *     hurtbox to 0.6 and, up close, lands its second hit on player 2 still reeling from the first; a snapshot restored mid-weave replays to the same hash.
 * It also saves SHOT_DIR/armor.png, a frame of that launcher, SHOT_DIR/bullet.png, a frame with a bullet 6 ticks into its flight, and SHOT_DIR/reload.png, a frame
 * with the reload meter about half full, SHOT_DIR/lean.png, a frame of the lean-back dodge, and
 * SHOT_DIR/blade-dancer.png, a frame of the blade dancer's wide arc with its hit ray drawn.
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

/* Runs in the page: the blade dancer's greybox kit on player 1 against a gunman player 2. Each case starts a fresh
   game with player 1 choosing the blade dancer in character select, places the players, and steps a script. */
function bladeDancerInPage() {
    const rr = window.rooftopRampage;
    const debug = rr.debug;
    const CONFIRM = 64, JUMP = 1, DASH = 2, LIGHT = 4, MEDIUM = 8, HEAVY = 16;
    const idle = { x: 0, y: 0, buttons: 0 };
    const out = {};
    debug.setSimPaused(true);
    const views = () => debug.getPlayerViews();
    const health = () => rr.getMatchState().players.map((p) => p.health);
    const startBattle = (p1x = -3, p2x = -2.5) => {
        debug.beginSession(2, 7);
        for (let i = 0; i < 400 && debug.getPhase() !== "Battle"; i++) {
            const p1 = debug.getPhase() === "CharacterSelect" && i < 2 ? { x: 127, y: 0, buttons: 0 } : { x: 0, y: 0, buttons: i % 10 === 5 ? CONFIRM : 0 };
            debug.stepSim([p1, { x: 0, y: 0, buttons: i % 10 === 5 ? CONFIRM : 0 }]);
        }
        for (let i = 0; i < 240; i++) debug.stepSim([idle, idle]);
        debug.placePlayer(0, p1x);
        debug.placePlayer(1, p2x);
        for (let i = 0; i < 40; i++) debug.stepSim([idle, idle]);
        /* Player 2 turns to face player 1. */
        for (let i = 0; i < 2; i++) debug.stepSim([idle, { x: p2x > p1x ? -127 : 127, y: 0, buttons: 0 }]);
        for (let i = 0; i < 20; i++) debug.stepSim([idle, idle]);
    };
    /* Steps TICKS ticks with P1(t) and P2(t) as inputs and logs both players' views, health and phase each tick. */
    const run = (ticks, p1, p2 = () => idle) => {
        const log = [];
        for (let t = 0; t < ticks; t++) {
            debug.stepSim([p1(t) || idle, p2(t) || idle]);
            const [a, b] = views();
            log.push({ t, a, b, h: health() });
        }
        return log;
    };
    const tap = (button, y = 0) => ({ x: 0, y, buttons: button });
    startBattle();
    out.kit = { p1: views()[0].kit, p2: views()[1].kit || "gunman" };
    /* The light string: three presses buffer jab, jab, front kick. */
    {
        startBattle();
        const h0 = health();
        const log = run(60, (t) => (t === 0 || t === 6 || t === 18) ? tap(LIGHT) : idle);
        out.lightString = { p2Damage: h0[1] - log[log.length - 1].h[1] };
    }
    /* The blade weave, pressed on time (each press during the previous step's active ticks) or late. */
    const weave = (presses) => {
        startBattle();
        const h0 = health();
        const log = run(70, (t) => { const press = presses.find((p) => p.t === t); return press ? tap(MEDIUM, press.y) : idle; });
        const hits = [];
        let prev = h0[1];
        log.forEach((e) => { if (e.h[1] < prev) hits.push(e.t); prev = e.h[1]; });
        const between = hits.length ? log.filter((e) => e.t > hits[0] && e.t < hits[hits.length - 1]) : [];
        return { p2Damage: h0[1] - log[log.length - 1].h[1], hits, freeBetween: between.some((e) => !e.b.inHitstun),
            moves: [...new Set(log.map((e) => e.a.move).filter((m) => m))] };
    };
    out.weave = {
        neutral: weave([{ t: 0, y: 0 }, { t: 7, y: 0 }, { t: 17, y: 0 }]),
        downDown: weave([{ t: 0, y: 0 }, { t: 7, y: -127 }, { t: 17, y: -127 }]),
        late: weave([{ t: 0, y: 0 }, { t: 22, y: 0 }])
    };
    /* The counter against player 2's jab, and against player 2's shot from 3 units away. */
    {
        startBattle();
        const h0 = health();
        const log = run(60, (t) => t === 0 ? tap(HEAVY) : idle, (t) => t === 2 ? tap(LIGHT) : idle);
        out.counterJab = { p1Damage: h0[0] - log[log.length - 1].h[0], p2Damage: h0[1] - log[log.length - 1].h[1],
            riposte: log.some((e) => e.a.move === "riposte") };
    }
    {
        startBattle(-3, 0);
        const h0 = health();
        const log = run(90, (t) => t === 20 ? tap(HEAVY) : idle, (t) => t === 0 ? tap(HEAVY) : idle);
        out.counterShot = { p1Damage: h0[0] - log[log.length - 1].h[0], p2Damage: h0[1] - log[log.length - 1].h[1],
            riposte: log.some((e) => e.a.move === "riposte"), bulletsLeft: log[log.length - 1].b.projectiles.length };
    }
    /* The wall plant: jump at the left wall holding toward it, hold still, then time out; and a plant slash. */
    const plant = (script, approach = (t) => ({ x: -127, y: 0, buttons: t < 12 ? JUMP : 0 })) => {
        startBattle(-100, 3);
        for (let i = 0; i < 3; i++) debug.stepSim([{ x: -127, y: 0, buttons: 0 }, idle]);
        let planted = -1;
        const log = [];
        for (let t = 0; t < 160; t++) {
            const input = planted < 0 ? approach(t) : (script(t - planted) || idle);
            debug.stepSim([input, idle]);
            const v = views()[0];
            if (planted < 0 && v.move === "plant") planted = t;
            log.push({ move: v.move, x: v.simX, y: v.simY });
        }
        const plantLog = planted >= 0 ? log.slice(planted) : [];
        const plantTicks = plantLog.findIndex((e) => e.move !== "plant");
        const ys = plantLog.slice(0, Math.max(0, plantTicks)).map((e) => e.y);
        const moves = log.filter((e, i) => i === 0 || log[i - 1].move !== e.move).map((e) => e.move);
        const slashTicks = log.filter((e) => e.move === "plantSlash").length;
        const slashEnd = log.findIndex((e, i) => i > 0 && log[i - 1].move === "plantSlash" && e.move !== "plantSlash");
        const floorY = Math.min(...log.map((e) => e.y));
        return { planted, plantTicks, moves, slashTicks, endAboveFloor: slashEnd >= 0 ? log[slashEnd].y - floorY : null,
            plantHeight: planted >= 0 ? log[planted].y - floorY : null, drift: ys.length ? Math.max(...ys) - Math.min(...ys) : -1,
            after: plantTicks >= 0 ? plantLog[plantTicks].move : null,
            awayFromWall: plantTicks >= 0 && plantLog.length > plantTicks + 12 ? plantLog[plantTicks + 12].x - plantLog[plantTicks].x : null,
            rise: plantTicks >= 0 && plantLog.length > plantTicks + 12 ? plantLog[plantTicks + 12].y - plantLog[plantTicks].y : null };
    };
    out.plant = {
        hold: plant(() => idle),
        slash: plant((i) => i === 10 ? tap(LIGHT, 127) : idle),
        away: plant((i) => i >= 10 ? { x: 127, y: 0, buttons: 0 } : idle),
        jump: plant((i) => i === 10 ? tap(JUMP) : idle),
        down: plant(() => ({ x: 0, y: -127, buttons: 0 })),
        dash: plant((i) => i === 10 ? { x: 127, y: 0, buttons: DASH } : idle),
        neutralDash: plant((i) => i === 10 ? tap(DASH) : idle),
        /* Planted after a jump and an upward slash, higher than a down-aimed slash travels in its 12 active ticks. */
        downSlash: plant((i) => i === 2 ? tap(LIGHT, -127) : idle,
            (t) => t < 6 ? tap(JUMP) : t === 6 ? tap(HEAVY, 127) : t < 30 ? idle : { x: -127, y: 0, buttons: 0 }),
        /* A short walk off the wall, a jump, then the stick toward the wall: she reaches it facing away. */
        backward: plant(() => idle, (t) => t < 6 ? { x: 127, y: 0, buttons: 0 } : t < 18 ? tap(JUMP) : { x: -127, y: 0, buttons: 0 })
    };
    /* A walk off the wall, a turn back to face it, an upward slash from the ground, a plant on the way down, then BUTTON
       with stick Y after dropping off the plant. */
    const afterUpSlash = (button, y) => plant((i) => i >= 10 ? { x: 127, y: i === 14 ? y : 0, buttons: i === 14 ? button : 0 } : idle,
        (t) => t < 20 ? { x: 127, y: 0, buttons: 0 } : t < 22 ? { x: -127, y: 0, buttons: 0 } : t === 22 ? tap(HEAVY, 127) : { x: -127, y: 0, buttons: 0 }).moves;
    out.afterUpSlash = { upHeavy: afterUpSlash(HEAVY, 127), downHeavy: afterUpSlash(HEAVY, -127), light: afterUpSlash(LIGHT, 0) };
    /* The upward slash from the ground, then up + heavy again in the air once it ends. */
    {
        startBattle(-3, 3);
        const log = run(60, (t) => (t === 0 || t === 30) ? tap(HEAVY, 127) : idle);
        out.upSlashGround = { starts: log.filter((e, i) => e.a.move === "upwardSlash" && (i === 0 || log[i - 1].a.move !== "upwardSlash")).length,
            airborneAt30: !log[30].a.grounded };
    }
    /* The descend: jump, then down + dash at the top of the jump. */
    {
        startBattle(-3, 3);
        const log = run(40, (t) => t < 10 ? tap(JUMP) : t === 12 ? { x: 0, y: -127, buttons: DASH } : idle);
        const at = log.findIndex((e) => e.a.move === "descend");
        out.descend = { at, yBefore: at > 0 ? log[at - 1].a.simY : null, yAt: at >= 0 ? log[at].a.simY : null, grounded: at >= 0 && log[at + 1].a.grounded, floorY: at >= 0 ? log[at + 6].a.simY : null,
            endlag: log.filter((e) => e.a.move === "descend").length };
    }
    /* The aura slash: one crescent at a time; it destroys a bullet it meets and flies on. */
    {
        startBattle(-4, 3);
        const log = run(90, (t) => (t === 0 || t === 30) ? tap(HEAVY, -127) : idle, (t) => t === 0 ? tap(HEAVY) : idle);
        const firstAura = log.findIndex((e) => e.a.projectiles.length > 0);
        out.aura = { firstAura, maxAuras: Math.max(...log.map((e) => e.a.projectiles.length)),
            p1Damage: log[0].h[0] - log[log.length - 1].h[0], p2Damage: log[0].h[1] - log[log.length - 1].h[1],
            bulletGoneWithAuraFlying: log.some((e, i) => i > 0 && log[i - 1].b.projectiles.length > 0 && e.b.projectiles.length === 0 && e.a.projectiles.length > 0) };
    }
    /* The spinning lunge's low hurtbox, and a snapshot taken mid-weave that replays to the same hash. */
    {
        startBattle(-3, 2);
        const log = run(20, (t) => t === 0 ? tap(MEDIUM, -127) : idle);
        out.lungeHurtbox = Math.min(...log.filter((e) => e.a.move === "lunge").map((e) => e.a.hurtbox));
        /* Up close both halves land, the second on player 2 still reeling from the first. */
        startBattle(-3, -2.4);
        const lungeLog = run(50, (t) => t === 0 ? tap(MEDIUM, -127) : idle);
        out.lungeClose = { p2Damage: lungeLog[0].h[1] - lungeLog[lungeLog.length - 1].h[1], secondHitReeling: false };
        lungeLog.forEach((e, i) => { if (i > 0 && e.h[1] < lungeLog[i - 1].h[1] && lungeLog[i - 1].b.inHitstun) out.lungeClose.secondHitReeling = true; });
        startBattle();
        run(8, (t) => t === 0 ? tap(MEDIUM) : idle);
        const bytes = debug.saveSim();
        const script = (t) => t === 0 ? tap(MEDIUM, 127) : t === 10 ? tap(MEDIUM, 127) : idle;
        run(40, script);
        const hash = debug.hashSim();
        debug.loadSim(bytes);
        run(40, script);
        out.snapshot = { hash, again: debug.hashSim() };
    }
    debug.setSimPaused(false);
    return out;
}

/* Runs in the page: the bowyer's greybox kit on player 1 against a gunman player 2. Each case starts a fresh game with
   player 1 choosing the bowyer, the last tile, in character select, places the players, and steps a script. */
function bowyerInPage() {
    const rr = window.rooftopRampage;
    const debug = rr.debug;
    const CONFIRM = 64, JUMP = 1, DASH = 2, LIGHT = 4, MEDIUM = 8, HEAVY = 16;
    const idle = { x: 0, y: 0, buttons: 0 };
    const out = {};
    debug.setSimPaused(true);
    const views = () => debug.getPlayerViews();
    const health = () => rr.getMatchState().players.map((p) => p.health);
    const startBattle = (p1x = -3, p2x = -2.5) => {
        debug.beginSession(2, 7);
        let selectTicks = 0;
        for (let i = 0; i < 400 && debug.getPhase() !== "Battle"; i++) {
            const selecting = debug.getPhase() === "CharacterSelect";
            /* Three presses right reach the last tile from any tile, then confirms. */
            const p1 = selecting && selectTicks < 18 ? { x: selectTicks % 6 < 2 ? 127 : 0, y: 0, buttons: 0 } : { x: 0, y: 0, buttons: i % 10 === 5 ? CONFIRM : 0 };
            if (selecting) selectTicks++;
            debug.stepSim([p1, { x: 0, y: 0, buttons: i % 10 === 5 && (!selecting || selectTicks > 18) ? CONFIRM : 0 }]);
        }
        for (let i = 0; i < 240; i++) debug.stepSim([idle, idle]);
        debug.placePlayer(0, p1x);
        debug.placePlayer(1, p2x);
        for (let i = 0; i < 40; i++) debug.stepSim([idle, idle]);
        /* Player 2 turns to face player 1. */
        for (let i = 0; i < 2; i++) debug.stepSim([idle, { x: p2x > p1x ? -127 : 127, y: 0, buttons: 0 }]);
        for (let i = 0; i < 20; i++) debug.stepSim([idle, idle]);
    };
    const run = (ticks, p1, p2 = () => idle) => {
        const log = [];
        for (let t = 0; t < ticks; t++) {
            debug.stepSim([p1(t) || idle, p2(t) || idle]);
            const [a, b] = views();
            log.push({ t, a, b, h: health() });
        }
        return log;
    };
    const tap = (button, y = 0) => ({ x: 0, y, buttons: button });
    const damage = (log) => [log[0].h[0] - log[log.length - 1].h[0], log[0].h[1] - log[log.length - 1].h[1]];
    startBattle();
    out.kit = { p1: views()[0].kit, p2: views()[1].kit || "gunman" };
    /* Bow smack, then smack 2 from a press in smack 1's window. */
    {
        startBattle();
        const log = run(50, (t) => (t === 0 || t === 7) ? tap(LIGHT) : idle);
        out.smacks = { p2Damage: damage(log)[1], moves: log.filter((e, i) => i === 0 || log[i - 1].a.move !== e.a.move).map((e) => e.a.move) };
    }
    /* The sweep kick trips player 2 upward. */
    {
        startBattle();
        const log = run(40, (t) => t < 3 ? tap(LIGHT, -127) : idle);
        out.sweep = { p2Damage: damage(log)[1], p2Rose: Math.max(...log.map((e) => e.b.simY)) - log[0].b.simY };
    }
    /* Charged arrows at player 2 4 units away: medium held for HOLD ticks, then let go. */
    const shoot = (hold) => {
        startBattle(-3, 1);
        let level = 0;
        const log = run(80, (t) => t < hold ? tap(MEDIUM) : idle);
        log.forEach((e) => { if (e.a.chargeLevel > level) level = e.a.chargeLevel; });
        return { p2Damage: damage(log)[1], level };
    };
    out.arrows = { level1: shoot(3), level2: shoot(30), level3: shoot(60) };
    /* At most two arrows fly at once: three quick level 1 shots at player 2 placed far away. */
    {
        startBattle(-6, 6);
        const log = run(60, (t) => (t % 18) < 3 && t < 54 ? tap(MEDIUM) : idle);
        out.maxArrows = Math.max(...log.map((e) => e.a.projectiles.length));
    }
    /* A level 3 arrow passes through player 2 and flies on. */
    {
        startBattle(-3, 0);
        const log = run(80, (t) => t < 60 ? tap(MEDIUM) : idle);
        const hit = log.findIndex((e, i) => i > 0 && e.h[1] < log[i - 1].h[1]);
        out.pierce = { hit, flyingAfter: hit >= 0 && hit + 2 < log.length ? log[hit + 2].a.projectiles.length : -1, p2Damage: damage(log)[1] };
    }
    /* A level 3 arrow meets player 2's bullet head-on: the bullet ends, the arrow flies on and hits. */
    {
        startBattle(-4, 4);
        const log = run(110, (t) => t < 60 ? tap(MEDIUM) : idle, (t) => t === 40 ? tap(HEAVY) : idle);
        out.clash = { p1Damage: damage(log)[0], p2Damage: damage(log)[1] };
    }
    /* The slide: its low hurtbox, its trip, and its 3 units. */
    {
        startBattle(-3, 0);
        const log = run(50, (t) => t < 3 ? tap(HEAVY, -127) : idle);
        const slid = log.filter((e) => e.a.move === "slide");
        out.slide = { hurtbox: Math.min(...slid.map((e) => e.a.hurtbox)), p2Damage: damage(log)[1] };
        startBattle(-3, 5);
        const x0 = views()[0].simX;
        const far = run(50, (t) => t < 3 ? tap(HEAVY, -127) : idle);
        out.slide.distance = far[far.length - 1].a.simX - x0;
    }
    /* The backdash hops about 2 units back; the front flip moves 1.5 forward in the flip stance and lands. */
    {
        startBattle(-3, 5);
        const x0 = views()[0].simX;
        const back = run(30, (t) => t < 3 ? tap(HEAVY) : idle);
        out.backdash = { distance: x0 - back[back.length - 1].a.simX, hittable: back.filter((e) => e.a.move === "backdash").every((e) => e.a.canBeHit) };
        startBattle(-3, 5);
        const fx = views()[0].simX;
        const fy = views()[0].simY;
        const flip = run(55, (t) => t < 3 ? tap(HEAVY, 127) : idle);
        const flipped = flip.filter((e) => e.a.move === "flip");
        out.flip = { ticks: flipped.length, distance: flip[flip.length - 1].a.simX - fx, peak: Math.max(...flip.map((e) => e.a.simY)) - fy,
            bottom: Math.min(...flipped.map((e) => e.a.hurtboxBottom)), landed: flip.some((e) => e.a.move === "flipLand") };
    }
    /* The axe kick from the flip lands on a standing player 2, who bounces up. */
    {
        startBattle(-3, -0.8);
        const log = run(60, (t) => t < 3 ? tap(HEAVY, 127) : t === 10 ? tap(LIGHT) : idle);
        const kicked = log.filter((e) => e.a.move === "axeKick");
        const hit = log.findIndex((e, i) => i > 0 && e.h[1] < log[i - 1].h[1]);
        out.axe = { p2Damage: damage(log)[1], bounced: hit >= 0 && Math.max(...log.slice(hit).map((e) => e.b.simY)) - log[hit].b.simY > 0.3,
            landed: log.some((e) => e.a.move === "axeLand"),
            drop: kicked.length > 6 ? { x: kicked[6].a.simX - kicked[5].a.simX, y: kicked[6].a.simY - kicked[5].a.simY } : null };
    }
    /* Down + light in the air is the same axe kick: a jump, then down + light over a standing player 2. */
    {
        startBattle(-3, -1.2);
        const log = run(70, (t) => t < 12 ? tap(JUMP) : t >= 14 && t < 17 ? tap(LIGHT, -127) : idle);
        const kicked = log.filter((e) => e.a.move === "axeKick");
        out.airAxe = { p2Damage: damage(log)[1], kicked: kicked.length, landed: log.some((e) => e.a.move === "axeLand"),
            drop: kicked.length > 6 ? { x: kicked[6].a.simX - kicked[5].a.simX, y: kicked[6].a.simY - kicked[5].a.simY } : null };
    }
    /* The wall kick: a jump toward the left wall, facing it, and one with her back to it. */
    const wallKick = (approach) => {
        startBattle(-100, 3);
        for (let i = 0; i < 3; i++) debug.stepSim([{ x: -127, y: 0, buttons: 0 }, idle]);
        const log = run(60, approach);
        const at = log.findIndex((e) => e.a.move === "wallKick");
        return { at, away: at >= 0 && at + 12 < log.length ? log[at + 12].a.simX - log[at].a.simX : null,
            rise: at >= 0 ? Math.max(...log.slice(at).map((e) => e.a.simY)) - log[at].a.simY : null, landed: log.some((e) => e.a.move === "flipLand"),
            cueBefore: at > 0 ? log[at - 1].a.wallKickReady : log.some((e) => e.a.wallKickReady), cueAfter: at >= 0 && log.slice(at + 1).some((e) => e.a.wallKickReady) };
    };
    const toWall = (buttons = 0) => ({ x: -127, y: 0, buttons });
    out.wallKick = {
        facing: wallKick((t) => toWall(t < 10 || (t >= 18 && t < 21) ? JUMP : 0)),
        backward: wallKick((t) => t < 6 ? { x: 127, y: 0, buttons: 0 } : t < 18 ? tap(JUMP) : toWall(t >= 26 && t < 29 ? JUMP : 0)),
        neutral: wallKick((t) => t < 10 || (t >= 18 && t < 21) ? tap(JUMP) : idle),
        noPress: wallKick((t) => toWall(t < 10 ? JUMP : 0)),
        fromFlip: wallKick((t) => t < 3 ? tap(HEAVY, 127) : t >= 12 && t < 15 ? tap(JUMP) : idle),
        fromFlipHeavy: wallKick((t) => t < 3 ? tap(HEAVY, 127) : t >= 12 && t < 15 ? tap(HEAVY) : idle)
    };
    /* Drawing in the air falls at half the engine's speed. */
    {
        startBattle(-3, 5);
        const log = run(40, (t) => t < 12 ? tap(JUMP) : tap(MEDIUM));
        const drawn = log.filter((e, i) => i > 0 && e.a.move === "draw" && log[i - 1].a.move === "draw" && !e.a.grounded);
        out.airDraw = { fall: drawn.length > 2 ? (drawn[1].a.simY - drawn[2].a.simY) * 60 : null };
    }
    /* Drawing keeps her facing: walking back while drawing, then a dash back that keeps the charge and returns to the draw. */
    {
        startBattle(-3, 6);
        const x0 = views()[0].simX;
        const log = run(110, (t) => t < 20 ? tap(MEDIUM) : t < 40 ? { x: -127, y: 0, buttons: MEDIUM } : t < 43 ? { x: -127, y: 0, buttons: MEDIUM | DASH } : t < 70 ? tap(MEDIUM) : idle);
        const firstDash = log.findIndex((e) => e.a.move === "dash");
        const backAfter = log.slice(firstDash).findIndex((e) => e.a.move === "draw");
        const released = log.findIndex((e) => e.a.move === "release");
        out.drawFacing = { walkedBack: log[19].a.simX - log[39].a.simX, dash: firstDash, dashedBack: firstDash >= 0 ? log[firstDash].a.simX - log[firstDash + 10].a.simX : null,
            redrawn: backAfter > 0, facedRightThroughout: log.slice(0, released >= 0 ? released + 1 : log.length).every((e) => !e.a.facingLeft),
            levelAtRelease: released > 0 ? log[released - 1].a.chargeLevel : 0, p1x: log[log.length - 1].a.simX - x0 };
    }
    /* A snapshot taken mid-draw replays to the same hash, an arrow in flight included. */
    {
        startBattle(-4, 4);
        run(20, () => tap(MEDIUM));
        const bytes = debug.saveSim();
        const script = (t) => t < 5 ? tap(MEDIUM) : t === 20 ? tap(HEAVY, 127) : t === 30 ? tap(LIGHT) : idle;
        run(60, script);
        const hash = debug.hashSim();
        debug.loadSim(bytes);
        run(60, script);
        out.snapshot = { hash, again: debug.hashSim() };
    }
    debug.setSimPaused(false);
    return out;
}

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
    /* The standing shot cancelled into the crouched shot: heavy held, then down added once the first bullet is out. */
    {
        startBattle();
        debug.placePlayer(0, -3);
        debug.placePlayer(1, 3);
        for (let i = 0; i < 60; i++) debug.stepSim([idle, idle]);
        const ammo = () => debug.getPlayerViews()[0].ammo;
        const start = ammo();
        let first = -1, second = -1;
        for (let t = 0; t < 90 && second < 0; t++) {
            debug.stepSim([{ x: 0, y: first >= 0 ? -127 : 0, buttons: HEAVY }, idle]);
            if (first < 0 && ammo() === start - 1) first = t;
            else if (first >= 0 && ammo() === start - 2) second = t;
        }
        out.shotCancel = { first, second, gap: second - first };
        /* A one-tick tap of down + heavy during the shot's windup, before its bullet is out, queues the same cancel. */
        startBattle();
        debug.placePlayer(0, -3);
        debug.placePlayer(1, 3);
        for (let i = 0; i < 60; i++) debug.stepSim([idle, idle]);
        const tapStart = ammo();
        let tapped = -1, firstTap = -1, secondTap = -1;
        for (let t = 0; t < 120 && secondTap < 0; t++) {
            const cell = debug.getPlayerViews()[0].simFrame;
            const tapNow = tapped < 0 && cell === 189;
            if (tapNow) tapped = t;
            debug.stepSim([t < 3 ? { x: 0, y: 0, buttons: HEAVY } : tapNow ? { x: 0, y: -127, buttons: HEAVY } : idle, idle]);
            if (firstTap < 0 && ammo() === tapStart - 1) firstTap = t;
            else if (firstTap >= 0 && ammo() === tapStart - 2) secondTap = t;
        }
        out.shotCancelTap = { tapped, first: firstTap, second: secondTap, gap: secondTap - firstTap };
        /* The crouched shot cancelled into the standing shot: down + heavy, then a level heavy tap before its bullet is out. */
        startBattle();
        debug.placePlayer(0, -3);
        debug.placePlayer(1, 3);
        for (let i = 0; i < 60; i++) debug.stepSim([idle, idle]);
        const standStart = ammo();
        let standTapped = -1, standFirst = -1, standSecond = -1;
        for (let t = 0; t < 120 && standSecond < 0; t++) {
            const v = debug.getPlayerViews()[0];
            const tapNow = standTapped < 0 && t > 3 && v.simFrame === 189;
            if (tapNow) standTapped = t;
            debug.stepSim([t < 3 ? { x: 0, y: -127, buttons: HEAVY } : tapNow ? { x: 0, y: 0, buttons: HEAVY } : idle, idle]);
            if (standFirst < 0 && ammo() === standStart - 1) standFirst = t;
            else if (standFirst >= 0 && ammo() === standStart - 2) standSecond = t;
        }
        out.crouchCancel = { tapped: standTapped, first: standFirst, second: standSecond, gap: standSecond - standFirst };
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
        let refillTicks = 0;
        while (refillTicks < 200 && view().ammo < 6) { debug.stepSim([idle, idle]); refillTicks++; }
        reload.secondsTotal = reload.progressAfterWait + (4 + refillTicks) / 60;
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
            log.push({ s: v.wallRunning ? "run" : v.flippingOff ? "flip" : "other", hit: v.canBeHit, cell: v.simFrame, x: v.simX, left: v.facingLeft });
        }
        const states = log.map((e) => e.s);
        const firstFlip = states.indexOf("flip");
        const afterRun = states.findIndex((s, i) => i > runStart && s !== "run");
        return {
            runStart, runTicks: afterRun >= 0 ? afterRun - runStart : -1, flipTicks: firstFlip >= 0 ? Math.max(0, log.slice(firstFlip).findIndex((e) => e.s !== "flip")) : 0,
            hittableOnWall: log.filter((e) => e.s !== "other" && e.hit).length,
            afterRun: afterRun >= 0 ? log[afterRun] : null,
            afterFlip: firstFlip >= 0 ? log.slice(firstFlip).find((e) => e.s !== "flip") || null : null,
            flipLasted: firstFlip >= 0 ? log.slice(firstFlip).findIndex((e) => e.s !== "flip") : -1,
            flipDistance: firstFlip > 0 ? Math.abs((log.slice(firstFlip).find((e) => e.s !== "flip") || log[log.length - 1]).x - log[firstFlip - 1].x) : null
        };
    };
    out.wallRun = {
        hold: wallRun(() => null),
        release: wallRun((i) => i >= 5 ? idle : null),
        away: wallRun((i) => i >= 5 ? { x: 127, y: 0, buttons: 0 } : null),
        jump: wallRun((i) => i >= 5 && i < 7 ? { x: -127, y: 0, buttons: 0 } : i >= 7 ? { x: -127, y: 0, buttons: JUMP } : null),
        awayEarlyLight: wallRun((i) => i === 5 ? { x: 127, y: 0, buttons: 0 } : i > 5 && i < 9 ? { x: 0, y: 0, buttons: LIGHT } : i >= 5 ? idle : null),
        down: wallRun((i) => i >= 5 ? { x: -127, y: -127, buttons: 0 } : null),
        headingRight: wallRun((i) => i >= 5 && i < 10 ? idle : i >= 10 && i < 24 ? { x: 127, y: 0, buttons: 0 } : i >= 5 ? idle : null),
        headingLeft: wallRun((i) => i >= 5 && i < 10 ? idle : i >= 10 && i < 24 ? { x: -127, y: 0, buttons: 0 } : i >= 5 ? idle : null),
        awayLateLight: wallRun((i) => i === 5 ? { x: 127, y: 0, buttons: 0 } : i >= 19 && i < 22 ? { x: 0, y: 0, buttons: LIGHT } : i >= 5 ? idle : null)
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
        /* Near-black only: a letter's anti-aliased edge blends with the bar behind it, dark over the empty bar and light over
           the fill, so counting the blends would make the total follow the fill as it sweeps under the word. */
        const dark = (x, y) => { const i = (y * c.width + x) * 4; return d[i] < 20 && d[i + 1] < 20 && d[i + 2] < 20; };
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
        /* The flip-off's sprite faces the heading picked in it: a wall run on the left wall, let go, then right held. */
        const flipSprite = await page.evaluate(() => new Promise((resolve) => {
            const debug = window.rooftopRampage.debug;
            const idle = { x: 0, y: 0, buttons: 0 };
            debug.setSimPaused(true);
            debug.beginSession(2, 7);
            for (let i = 0; i < 400 && debug.getPhase() !== "Battle"; i++) debug.stepSim([{ x: 0, y: 0, buttons: i % 10 === 5 ? 64 : 0 }, { x: 0, y: 0, buttons: i % 10 === 5 ? 64 : 0 }]);
            for (let i = 0; i < 240; i++) debug.stepSim([idle, idle]);
            debug.placePlayer(0, -100);
            debug.placePlayer(1, 3);
            for (let i = 0; i < 30; i++) debug.stepSim([idle, idle]);
            for (let i = 0; i < 3; i++) debug.stepSim([{ x: -127, y: 0, buttons: 0 }, idle]);
            for (let i = 0; i < 8; i++) debug.stepSim([{ x: -127, y: 0, buttons: 1 }, idle]);
            debug.stepSim([idle, idle]);
            for (let i = 0; i < 4; i++) debug.stepSim([{ x: 127, y: 0, buttons: 0 }, idle]);
            /* The simulation stays paused, as the gunman cases leave it for the checks after them. */
            requestAnimationFrame(() => requestAnimationFrame(() => {
                const v = debug.getPlayerViews()[0];
                resolve({ flippingOff: v.flippingOff, facingLeft: v.facingLeft, spriteMirrored: v.spriteMirrored });
            }));
        }));
        console.log(`flip-off sprite: ${JSON.stringify(flipSprite)}`);
        check(flipSprite.flippingOff && flipSprite.facingLeft && !flipSprite.spriteMirrored,
            `flip-off sprite: expected right held in the flip-off to draw the sprite facing right while he still faces the wall, got ${JSON.stringify(flipSprite)}`);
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
        /* The tint pulses, so it is sampled on 16 frames (at least a quarter second, one pulse) and the deepest gold kept. */
        const armorTint = await page.evaluate(() => new Promise((resolve) => {
            const tints = [];
            const sample = () => {
                tints.push(window.rooftopRampage.debug.getPlayerViews()[0].tint);
                if (tints.length < 16) requestAnimationFrame(sample); else resolve(tints.reduce((a, b) => (b[2] < a[2] ? b : a)));
            };
            requestAnimationFrame(sample);
        }));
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
        console.log(`shot cancel: ${JSON.stringify(r.shotCancel)}`);
        check(r.shotCancel.first >= 0 && r.shotCancel.second > r.shotCancel.first && r.shotCancel.gap < 20,
            `shot cancel: expected down + heavy to cancel the standing shot into the crouched shot, got ${JSON.stringify(r.shotCancel)}`);
        console.log(`shot cancel tap: ${JSON.stringify(r.shotCancelTap)}`);
        check(r.shotCancelTap.tapped >= 0 && r.shotCancelTap.tapped < r.shotCancelTap.first && r.shotCancelTap.second > r.shotCancelTap.first && r.shotCancelTap.gap < 20,
            `shot cancel: expected a down + heavy tap before the bullet is out to queue the cancel, got ${JSON.stringify(r.shotCancelTap)}`);
        console.log(`ammo and reload: ${JSON.stringify(rl)}`);
        check(rl.ammoStart === 6 && rl.ammoAfterSix === 0, `ammo: expected 6 bullets, empty after six shots, got ${JSON.stringify(rl)}`);
        check(rl.reloadingOnSeventh && rl.ammoOnSeventh === 0, `reload: expected the seventh press to reload, got ${JSON.stringify(rl)}`);
        check(!rl.reloadingAfterDash && rl.progressAtDash > 0.5 && rl.progressAfterWait >= rl.progressAtDash && rl.progressAfterWait < 2,
            `reload: expected a dash to cancel the reload and keep its progress, got ${JSON.stringify(rl)}`);
        check(Math.abs(rl.secondsTotal - 2) < 0.04, `reload: expected 2 s of reloading in all, got ${JSON.stringify(rl)}`);
        console.log(`crouch shot cancel: ${JSON.stringify(r.crouchCancel)}`);
        check(r.crouchCancel.tapped >= 0 && r.crouchCancel.tapped < r.crouchCancel.first && r.crouchCancel.second > r.crouchCancel.first && r.crouchCancel.gap < 20,
            `crouch shot cancel: expected a level heavy tap in the crouched shot to queue a cancel into the standing shot, got ${JSON.stringify(r.crouchCancel)}`);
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
        check(wr.release.afterRun && wr.release.afterRun.s === "flip" && !wr.release.afterRun.hit,
            `wall run: expected letting go of the stick to flip off the wall, got ${JSON.stringify(wr.release)}`);
        check(wr.down.afterRun && wr.down.afterRun.s === "other" && wr.down.afterRun.hit && wr.down.flipTicks === 0,
            `wall run: expected down to drop into the fall with no flip, got ${JSON.stringify(wr.down)}`);
        check(wr.release.flipLasted === 22 && wr.release.afterFlip.left && wr.headingRight.flipLasted === 22 && !wr.headingRight.afterFlip.left
            && wr.headingLeft.flipLasted === 22 && wr.headingLeft.afterFlip.left,
            `flip-off heading: expected left or right held in the flip-off to pick the facing it ends in without ending it early, and no input to keep his facing, got ${JSON.stringify({ none: wr.release, right: wr.headingRight, left: wr.headingLeft })}`);
        check(wr.away.afterRun && wr.away.afterRun.s === "flip" && !wr.away.afterRun.hit,
            `wall run: expected away to flip off the wall, invulnerable, got ${JSON.stringify(wr.away)}`);
        check(wr.jump.afterRun && wr.jump.afterRun.s === "flip" && wr.jump.runTicks <= 9,
            `wall run: expected a fresh jump press to flip off the wall, got ${JSON.stringify(wr.jump)}`);
        check(wr.awayEarlyLight.flipLasted === 22 && Math.abs(wr.awayEarlyLight.flipDistance - 2.2) < 0.15,
            `flip-off: expected 22 ticks and about 2.2 units off the wall when left alone, got ${JSON.stringify(wr.awayEarlyLight)}`);
        check(wr.awayEarlyLight.flipLasted > 8 && wr.awayLateLight.flipLasted > 11 && wr.awayLateLight.flipLasted < wr.awayEarlyLight.flipLasted
            && wr.awayLateLight.afterFlip.cell >= 49 && wr.awayLateLight.afterFlip.cell <= 57,
            `wall run: expected light in the flip-off's first ticks to be ignored and light from its 12th tick to end it in the jump kick, got ${JSON.stringify({ early: wr.awayEarlyLight, late: wr.awayLateLight })}`);
        const spin = r.moves["air medium"], kick = r.moves["air light"];
        check(Math.abs(spin.rise - kick.rise) < 0.01, `air medium: expected the spin kick to rise as the air light kick does (${kick.rise.toFixed(2)}), got ${spin.rise.toFixed(2)}`);
        const plain = r.moves["medium, jabbed"];
        check(plain.cells.includes(125), `no armor: expected the jab to interrupt a neutral medium, got ${JSON.stringify(plain)}`);
        /* Runs last: player 1 keeps the blade dancer in later sessions. */
        const sw = await page.evaluate(bladeDancerInPage);
        console.log(`blade dancer: ${JSON.stringify(sw)}`);
        /* The mannequin's visibility syncs on the render loop, so it is read after two frames. */
        const swView = await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() =>
            resolve(window.rooftopRampage.debug.getPlayerViews()[0])))));
        /* A frame of the wide arc's sweep, with its hit ray drawn. */
        const arc = await page.evaluate(() => new Promise((resolve) => {
            const debug = window.rooftopRampage.debug;
            const idle = { x: 0, y: 0, buttons: 0 };
            debug.setSimPaused(true);
            debug.stepSim([{ x: 0, y: 127, buttons: 8 }, idle]);
            for (let i = 0; i < 18; i++) debug.stepSim([idle, idle]);
            requestAnimationFrame(() => requestAnimationFrame(() => resolve(debug.getPlayerViews()[0])));
        }));
        await page.screenshot({ path: path.join(shotDir, "blade-dancer.png") });
        await page.evaluate(() => window.rooftopRampage.debug.setSimPaused(false));
        check(arc.move === "wideArc" && arc.rayLines === 1, `blade dancer view: expected the wide arc drawn with its one hit ray, got ${JSON.stringify({ move: arc.move, rayLines: arc.rayLines })}`);
        check(sw.kit.p1 === "bladeDancer" && sw.kit.p2 === "gunman" && swView.visible, `blade dancer: expected player 1 built as a visible blade dancer against a gunman, got ${JSON.stringify({ kit: sw.kit, visible: swView.visible })}`);
        check(sw.lightString.p2Damage === 1700, `blade dancer light string: expected jab, jab, front kick for 1700, got ${JSON.stringify(sw.lightString)}`);
        check(sw.weave.neutral.p2Damage === 3100 && sw.weave.neutral.hits.length === 3 && !sw.weave.neutral.freeBetween,
            `blade weave: expected starter, neutral continuation and neutral finisher as a true combo for 3100, got ${JSON.stringify(sw.weave.neutral)}`);
        check(sw.weave.downDown.p2Damage === 2800 && !sw.weave.downDown.freeBetween && sw.weave.downDown.moves.includes("finDown"),
            `blade weave: expected starter, down continuation and down finisher as a true combo for 2800, got ${JSON.stringify(sw.weave.downDown)}`);
        check(sw.weave.late.hits.length === 2 && sw.weave.late.freeBetween,
            `blade weave: expected a continuation pressed late to land with player 2 free in between, got ${JSON.stringify(sw.weave.late)}`);
        check(sw.counterJab.p1Damage === 0 && sw.counterJab.p2Damage === 1200 && sw.counterJab.riposte,
            `counter: expected a countered jab to deal nothing and the riposte to deal 1200, got ${JSON.stringify(sw.counterJab)}`);
        check(sw.counterShot.p1Damage === 0 && sw.counterShot.riposte && sw.counterShot.p2Damage === 0 && sw.counterShot.bulletsLeft === 0,
            `counter: expected a countered bullet to end, trigger the riposte and leave the shooter 3 units away untouched, got ${JSON.stringify(sw.counterShot)}`);
        check(sw.plant.hold.planted >= 0 && sw.plant.hold.plantTicks === 90 && sw.plant.hold.drift < 0.001,
            `wall plant: expected the plant to hold still for 90 ticks, got ${JSON.stringify(sw.plant.hold)}`);
        check(sw.plant.slash.after === "plantSlash", `wall plant: expected light to start the plant slash, got ${JSON.stringify(sw.plant.slash)}`);
        check(sw.plant.jump.after === "wallJump" && sw.plant.jump.awayFromWall > 1.1 && sw.plant.jump.awayFromWall < 1.25 && sw.plant.jump.rise > 0.85 && sw.plant.jump.rise < 1.05,
            `wall plant: expected jump to leap about 1.2 away from the wall and 1 up in 12 ticks, got ${JSON.stringify(sw.plant.jump)}`);
        const slashes = (moves) => moves.filter((m) => m === "upwardSlash").length;
        const au = sw.afterUpSlash;
        check(slashes(au.upHeavy) === 1 && au.upHeavy.includes("plant") && slashes(au.downHeavy) === 1 && !au.downHeavy.includes("auraSlash")
            && slashes(au.light) === 1 && au.light.includes("airKick"),
            `upward slash: expected no heavy attack after it until landing, a wall plant included, and air lights still allowed, got ${JSON.stringify(au)}`);
        check(sw.upSlashGround.starts === 1 && sw.upSlashGround.airborneAt30,
            `upward slash: expected one from the ground to use up the airtime's slash, got ${JSON.stringify(sw.upSlashGround)}`);
        check(sw.plant.down.plantTicks === 30 && sw.plant.down.after !== "descend",
            `wall plant: expected down held for 30 ticks to drop her, got ${JSON.stringify(sw.plant.down)}`);
        check(sw.plant.dash.plantTicks === 10 && sw.plant.dash.after === "dash" && sw.plant.dash.awayFromWall > 0.5,
            `wall plant: expected away + dash to dash her off the wall at once, got ${JSON.stringify(sw.plant.dash)}`);
        check(sw.plant.downSlash.after === "plantSlash" && sw.plant.downSlash.plantHeight > 1.6 && sw.plant.downSlash.endAboveFloor < 0.01,
            `wall plant: expected a down-aimed plant slash to last until she lands, got ${JSON.stringify(sw.plant.downSlash)}`);
        check(sw.plant.neutralDash.plantTicks === 90, `wall plant: expected a neutral dash to leave her on the wall, got ${JSON.stringify(sw.plant.neutralDash)}`);
        check(sw.plant.backward.planted > 18 && sw.plant.backward.plantTicks === 90,
            `wall plant: expected her to plant reaching the wall facing away from it, got ${JSON.stringify(sw.plant.backward)}`);
        check(sw.plant.away.plantTicks === 10 && sw.plant.away.after !== "plantSlash",
            `wall plant: expected away to drop her off the wall, got ${JSON.stringify(sw.plant.away)}`);
        check(sw.descend.at > 0 && sw.descend.yBefore - sw.descend.yAt > 0.5 && sw.descend.grounded && Math.abs(sw.descend.floorY - sw.descend.yAt) < 0.001 && sw.descend.endlag === 4,
            `descend: expected down + dash in the air to land at once with 4 ticks of endlag, got ${JSON.stringify(sw.descend)}`);
        check(sw.aura.firstAura >= 15 && sw.aura.firstAura <= 18 && sw.aura.maxAuras === 1 && sw.aura.p1Damage === 0 && sw.aura.bulletGoneWithAuraFlying,
            `aura slash: expected one crescent from the 16th tick that destroys player 2's bullet and flies on, got ${JSON.stringify(sw.aura)}`);
        check(sw.lungeClose.secondHitReeling && sw.lungeClose.p2Damage === 1500,
            `spinning lunge: expected 600 then 900, the second hit landing on player 2 still reeling from the first, got ${JSON.stringify(sw.lungeClose)}`);
        check(sw.lungeHurtbox === 0.6, `spinning lunge: expected a 0.6 hurtbox, got ${sw.lungeHurtbox}`);
        check(sw.snapshot.hash === sw.snapshot.again, `blade dancer snapshot: a restore mid-weave ends on hash ${sw.snapshot.again}, expected ${sw.snapshot.hash}`);
        /* Runs after the blade dancer: player 1 picks the bowyer from whichever tile it was left on. */
        const bw = await page.evaluate(bowyerInPage);
        console.log(`bowyer: ${JSON.stringify(bw)}`);
        const bwView = await page.evaluate(() => new Promise((resolve) => {
            const debug = window.rooftopRampage.debug;
            debug.setSimPaused(true);
            for (let i = 0; i < 30; i++) debug.stepSim([{ x: 0, y: 0, buttons: 8 }, { x: 0, y: 0, buttons: 0 }]);
            requestAnimationFrame(() => requestAnimationFrame(() => resolve(debug.getPlayerViews()[0])));
        }));
        await page.screenshot({ path: path.join(shotDir, "bowyer.png") });
        const cueView = await page.evaluate(() => new Promise((resolve) => {
            const debug = window.rooftopRampage.debug;
            debug.placePlayer(0, -100);
            for (let i = 0; i < 40; i++) debug.stepSim([{ x: 0, y: 0, buttons: 0 }, { x: 0, y: 0, buttons: 0 }]);
            for (let i = 0; i < 14; i++) debug.stepSim([{ x: 0, y: 0, buttons: 1 }, { x: 0, y: 0, buttons: 0 }]);
            requestAnimationFrame(() => requestAnimationFrame(() => resolve(debug.getPlayerViews()[0])));
        }));
        await page.screenshot({ path: path.join(shotDir, "bowyer-wall-kick-cue.png") });
        check(cueView.wallKickReady && !cueView.grounded, `wall kick cue: expected the cue in the air beside the left wall, got ${JSON.stringify({ ready: cueView.wallKickReady, grounded: cueView.grounded })}`);
        await page.evaluate(() => window.rooftopRampage.debug.setSimPaused(false));
        check(bw.kit.p1 === "bowyer" && bw.kit.p2 === "gunman" && bwView.visible && bwView.move === "draw",
            `bowyer: expected player 1 built as a visible bowyer, drawn mid-draw, against a gunman, got ${JSON.stringify({ kit: bw.kit, visible: bwView.visible, move: bwView.move })}`);
        check(bw.smacks.p2Damage === 1400 && bw.smacks.moves.includes("smack2"), `bow smacks: expected smack and smack 2 for 1400, got ${JSON.stringify(bw.smacks)}`);
        check(bw.sweep.p2Damage === 700 && bw.sweep.p2Rose > 0.2, `sweep kick: expected 700 and player 2 tripped upward, got ${JSON.stringify(bw.sweep)}`);
        check(bw.arrows.level1.p2Damage === 400 && bw.arrows.level1.level === 1 && bw.arrows.level2.p2Damage === 1000 && bw.arrows.level2.level === 2
            && bw.arrows.level3.p2Damage === 1600 && bw.arrows.level3.level === 3,
            `charged arrows: expected 400, 1000 and 1600 at levels 1, 2 and 3, got ${JSON.stringify(bw.arrows)}`);
        check(bw.maxArrows === 2, `charged arrows: expected at most two in flight, got ${bw.maxArrows}`);
        check(bw.pierce.hit >= 0 && bw.pierce.flyingAfter === 1 && bw.pierce.p2Damage === 1600,
            `level 3 arrow: expected it to hit player 2 and fly on, got ${JSON.stringify(bw.pierce)}`);
        check(bw.clash.p1Damage === 0 && bw.clash.p2Damage === 1600,
            `arrow clash: expected a level 3 arrow to end player 2's bullet and still hit for 1600, got ${JSON.stringify(bw.clash)}`);
        check(bw.slide.hurtbox === 0.45 && bw.slide.p2Damage === 600 && bw.slide.distance > 2.8 && bw.slide.distance < 3.3,
            `slide: expected a 0.45 hurtbox, 600 damage and about 3 units, got ${JSON.stringify(bw.slide)}`);
        check(bw.backdash.distance > 1.9 && bw.backdash.distance < 2.1 && bw.backdash.hittable,
            `backdash: expected a hittable hop of about 2 units back, got ${JSON.stringify(bw.backdash)}`);
        check(bw.flip.ticks === 39 && bw.flip.distance > 2.9 && bw.flip.distance < 3.1 && Math.abs(bw.flip.peak - 2.4) < 0.01 && bw.flip.bottom === 0.4 && bw.flip.landed,
            `front flip: expected 39 ticks in the flip stance (hurtbox from 0.4 up), 3 units forward, about 2.4 up, then the landing, got ${JSON.stringify(bw.flip)}`);
        check(bw.axe.p2Damage === 1300 && bw.axe.bounced && bw.axe.landed && bw.axe.drop && Math.abs(bw.axe.drop.x - 0.2) < 0.001 && Math.abs(bw.axe.drop.y + 0.2) < 0.001,
            `axe kick: expected a diagonal drop of 0.2 forward and 0.2 down a tick, 1300 on a standing player 2, who bounces up, then the landing, got ${JSON.stringify(bw.axe)}`);
        check(bw.airAxe.kicked > 0 && bw.airAxe.p2Damage === 1300 && bw.airAxe.landed && bw.airAxe.drop && Math.abs(bw.airAxe.drop.x - 0.2) < 0.001 && Math.abs(bw.airAxe.drop.y + 0.2) < 0.001,
            `air axe kick: expected down + light in the air to drop diagonally as the axe kick, hit player 2 for 1300 and land, got ${JSON.stringify(bw.airAxe)}`);
        check([bw.wallKick.facing, bw.wallKick.backward, bw.wallKick.neutral, bw.wallKick.fromFlip, bw.wallKick.fromFlipHeavy].every((k) => k.at >= 0 && Math.abs(k.away - 0.4) < 0.001 && k.rise > 0.9) && bw.wallKick.noPress.at < 0
            && [bw.wallKick.facing, bw.wallKick.backward, bw.wallKick.neutral, bw.wallKick.fromFlip, bw.wallKick.fromFlipHeavy, bw.wallKick.noPress].every((k) => k.cueBefore && !k.cueAfter),
            `wall kick: expected a kick on a fresh jump press near a wall with or without holding toward it, or jump or heavy out of the front flip, 0.4 units off the wall in 12 ticks, rising over 0.9, with the cue shown until the kick and not after, got ${JSON.stringify(bw.wallKick)}`);
        check(bw.airDraw.fall !== null && Math.abs(bw.airDraw.fall - 2.5) < 0.01, `air draw: expected a fall of 2.5 units/s while drawing in the air, got ${JSON.stringify(bw.airDraw)}`);
        check(bw.drawFacing.walkedBack > 0.3 && bw.drawFacing.dash >= 0 && bw.drawFacing.dashedBack > 1 && bw.drawFacing.redrawn
            && bw.drawFacing.facedRightThroughout && bw.drawFacing.levelAtRelease === 3,
            `draw facing: expected a backward walk and a backward dash out of the draw, still facing forward, back into the draw with the charge kept to level 3, got ${JSON.stringify(bw.drawFacing)}`);
        check(bw.snapshot.hash === bw.snapshot.again, `bowyer snapshot: a restore mid-draw ends on hash ${bw.snapshot.again}, expected ${bw.snapshot.hash}`);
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
