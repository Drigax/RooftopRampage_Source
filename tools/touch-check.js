#!/usr/bin/env node
/*
 * Touch controls and play mode check for a test build (npm run build:test): serves BUILD_DIR and loads the game in
 * headless Chromium as a 390x844 touch phone in portrait.
 *
 * 1. A tap on the canvas leaves the title screen, creates the touch gamepad and starts play mode. Portrait layout: the
 *    canvas at the top at full width and 16:9, the joystick and the five buttons below it and inside the screen.
 * 2. Joystick directions: right, up-right, a 20° drift that stays right, down, and a nudge inside the dead zone.
 * 3. Multi-touch through the DevTools protocol (a touchEnd lists the fingers it lifts; an empty one lifts all): two buttons pressed together and released one at a time, a button
 *    released while the joystick is held, three fingers lifted at once, and a touchcancel, each leaving no input held.
 * 4. A one-player game started with every finger lifted: holding the joystick right runs player 1, twice, with the
 *    finger lifted in between (Babylon drops a touch device when its finger lifts).
 * 5. Landscape (844x390): the canvas fills the height and the gamepad overlays it.
 * 6. EXIT leaves play mode.
 * Saves SHOT_DIR/touch-portrait.png, touch-landscape.png, and portrait shots of the one-player session's screens:
 * touch-character-select.png, touch-level-select.png and touch-battle.png; and touch-credits.png, the credits opened
 * with a tap on their button.
 *
 * Usage: node tools/touch-check.js [BUILD_DIR=dist-test] [SHOT_DIR=smoke-shots]
 *
 * Exits 1 on a failed check or a page error. Needs Playwright's Chromium: `npx playwright-core install chromium`.
 */
const fs = require("fs");
const path = require("path");
const { chromium } = require("playwright-core");
const { serve } = require("./static-server");

const buildDir = path.resolve(process.argv[2] || "dist-test");
const shotDir = path.resolve(process.argv[3] || "smoke-shots");
const RELEASED = { x: 0, y: 0, jump: false, dash: false, light: false, medium: false, heavy: false };

(async () => {
    fs.mkdirSync(shotDir, { recursive: true });
    const server = await serve(buildDir);
    const url = `http://127.0.0.1:${server.address().port}/?mm=off`;
    const browser = await chromium.launch({ args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"] });
    const failures = [];
    const check = (ok, message) => { console.log(`${message}: ${ok ? "ok" : "FAILED"}`); if (!ok) failures.push(message); };
    try {
        const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, hasTouch: true, isMobile: true });
        const page = await context.newPage();
        const errors = [];
        page.on("pageerror", (e) => errors.push(e.message));
        await page.goto(url, { waitUntil: "load" });
        await page.waitForFunction(() => window.rooftopRampage && window.rooftopRampage.getTouchInput, null, { timeout: 30000 });
        await page.waitForTimeout(8000);
        const cdp = await context.newCDPSession(page);
        /* Chromium delivers touch moves with the next frame, so each event waits a few frames before the state is read. */
        const touch = async (type, points) => {
            await cdp.send("Input.dispatchTouchEvent", { type, touchPoints: points.map(([id, x, y]) => ({ id, x, y })) });
            await page.waitForTimeout(100);
        };
        const input = () => page.evaluate(() => window.rooftopRampage.getTouchInput());
        const box = async (selector) => page.locator(selector).boundingBox();
        const center = (b) => [b.x + b.width / 2, b.y + b.height / 2];
        const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

        /* 1. Tap to start, portrait layout. */
        await page.locator("#renderCanvas").scrollIntoViewIfNeeded();
        const tapAt = center(await box("#renderCanvas"));
        await touch("touchStart", [[1, ...tapAt]]);
        await touch("touchEnd", []);
        check(await page.evaluate(() => document.getElementById("stage").classList.contains("playing")), "tap starts play mode");
        check(await input() !== null, "tap creates the touch gamepad");
        const canvas = await box("#renderCanvas");
        check(Math.abs(canvas.y) <= 1 && Math.abs(canvas.width - 390) <= 1 && Math.abs(canvas.width / canvas.height - 16 / 9) < 0.02,
            `portrait: canvas at the top, full width, 16:9 (${canvas.x},${canvas.y} ${canvas.width}x${canvas.height})`);
        const parts = ["#touchPad .touch-stick", ".touch-light", ".touch-medium", ".touch-heavy", ".touch-jump", ".touch-dash"];
        const boxes = {};
        for (const selector of parts) {
            boxes[selector] = await box(selector);
        }
        check(parts.every((s) => boxes[s] && boxes[s].y >= canvas.y + canvas.height && boxes[s].x >= 0
            && boxes[s].x + boxes[s].width <= 390 && boxes[s].y + boxes[s].height <= 844),
            "portrait: joystick and buttons below the canvas, inside the screen");
        check(await page.locator(".touch-light").innerText() === "L" && await page.locator(".touch-medium").innerText() === "M"
            && await page.locator(".touch-heavy").innerText() === "H", "buttons labelled L, M, H");
        fs.writeFileSync(path.join(shotDir, "touch-portrait.png"), await page.screenshot());
        /* Credits, opened with a tap on its button and closed with a tap on Back. */
        const tapControl = async (name) => {
            const at = await page.evaluate((n) => window.rooftopRampage.getGuiControlCenter(n), name);
            if (!at) return false;
            await touch("touchStart", [[20, at.x, at.y]]);
            await touch("touchEnd", []);
            await page.waitForTimeout(500);
            return true;
        };
        check(await tapControl("Button_Credits"), "Credits button on screen");
        await page.waitForTimeout(2000);
        fs.writeFileSync(path.join(shotDir, "touch-credits.png"), await page.screenshot());
        check(await tapControl("CreditsBackButton"), "credits Back button on screen");
        check(await page.evaluate(() => window.rooftopRampage.getGuiControlCenter("Button_OnePlayer")) !== null, "Back returns to the main menu");

        /* 2. Joystick directions. */
        const stick = boxes["#touchPad .touch-stick"];
        const [sx, sy] = center(stick);
        const reach = stick.width / 2;
        const direction = async (degrees, fraction) => {
            const r = (degrees * Math.PI) / 180;
            await touch("touchStart", [[2, sx, sy]]);
            await touch("touchMove", [[2, sx + Math.cos(r) * reach * fraction, sy - Math.sin(r) * reach * fraction]]);
            const read = await input();
            await touch("touchEnd", []);
            return [read.x, read.y];
        };
        check(same(await direction(0, 0.9), [1, 0]), "joystick right reads (1, 0)");
        const upRight = await direction(45, 0.9);
        check(same(upRight, [1, 1]), `joystick up-right reads (1, 1) (${upRight})`);
        check(same(await direction(20, 0.9), [1, 0]), "joystick 20° above right reads (1, 0)");
        check(same(await direction(270, 0.9), [0, -1]), "joystick down reads (0, -1)");
        check(same(await direction(0, 0.1), [0, 0]), "joystick inside the dead zone reads (0, 0)");
        check(same(await input(), RELEASED), "joystick released");

        /* 3. Multi-touch. */
        const L = center(boxes[".touch-light"]), M = center(boxes[".touch-medium"]), J = center(boxes[".touch-jump"]);
        await touch("touchStart", [[3, ...L]]);
        await touch("touchStart", [[3, ...L], [4, ...M]]);
        let read = await input();
        check(read.light && read.medium, "light and medium held together");
        await touch("touchEnd", [[3, ...L]]);
        read = await input();
        check(!read.light && read.medium, `lifting light keeps medium held (${JSON.stringify(read)})`);
        await touch("touchEnd", []);
        check(same(await input(), RELEASED), "lifting medium releases everything");

        await touch("touchStart", [[5, sx, sy]]);
        await touch("touchMove", [[5, sx + reach * 0.9, sy]]);
        await touch("touchStart", [[5, sx + reach * 0.9, sy], [6, ...J]]);
        read = await input();
        check(read.x === 1 && read.jump, "jump held with the joystick right");
        await touch("touchEnd", [[6, ...J]]);
        read = await input();
        check(read.x === 1 && !read.jump, "lifting jump keeps the joystick right");
        await touch("touchEnd", []);
        check(same(await input(), RELEASED), "lifting the joystick releases everything");

        await touch("touchStart", [[7, ...L], [8, ...M], [9, ...J]]);
        read = await input();
        check(read.light && read.medium && read.jump, "three buttons held together");
        await touch("touchEnd", []);
        check(same(await input(), RELEASED), "three fingers lifted at once release everything");

        await touch("touchStart", [[10, ...L], [11, sx, sy - reach * 0.9]]);
        await touch("touchCancel", []);
        check(same(await input(), RELEASED), "touchcancel releases everything");

        /* 4. A one-player game started with every finger lifted: the joystick still drives player 1. The simulation is
           stepped by hand; ticks stepped without inputs read the devices as live play does. */
        /* Each session screen is saved as it is reached: SHOT_DIR/touch-character-select.png, touch-level-select.png and touch-battle.png. */
        const stepToPhase = (phase) => page.evaluate((want) => {
            const debug = window.rooftopRampage.debug;
            for (let i = 0; i < 400 && debug.getPhase() !== want; i++) debug.stepSim([{ x: 0, y: 0, buttons: i % 10 === 5 ? 64 : 0 }]);
            for (let i = 0; i < 30; i++) debug.stepSim([{ x: 0, y: 0, buttons: 0 }]);
            return debug.getPhase();
        }, phase);
        const shoot = async (name) => { await page.waitForTimeout(400); fs.writeFileSync(path.join(shotDir, name), await page.screenshot()); };
        await page.evaluate(() => {
            const debug = window.rooftopRampage.debug;
            debug.setSimPaused(true);
            debug.beginSession(1, 7);
            for (let i = 0; i < 30; i++) debug.stepSim([{ x: 0, y: 0, buttons: 0 }]);
        });
        await shoot("touch-character-select.png");
        await stepToPhase("LevelSelect");
        await shoot("touch-level-select.png");
        await stepToPhase("Battle");
        await page.evaluate(() => { for (let i = 0; i < 210; i++) window.rooftopRampage.debug.stepSim([{ x: 0, y: 0, buttons: 0 }]); });
        await shoot("touch-battle.png");
        const runRight = async () => {
            const x0 = await page.evaluate(() => window.rooftopRampage.debug.getPlayerViews()[0].simX);
            await touch("touchStart", [[12, sx, sy]]);
            await touch("touchMove", [[12, sx + reach * 0.9, sy]]);
            const x1 = await page.evaluate(() => {
                const debug = window.rooftopRampage.debug;
                for (let i = 0; i < 30; i++) debug.stepSim();
                return debug.getPlayerViews()[0].simX;
            });
            await touch("touchEnd", []);
            return x1 - x0;
        };
        const phase = await page.evaluate(() => window.rooftopRampage.debug.getPhase());
        const moved = await runRight();
        check(phase === "Battle" && moved > 0.5, `joystick right runs player 1 in a game started with no finger down (${phase}, moved ${moved.toFixed(2)})`);
        const movedAgain = await runRight();
        check(movedAgain > 0.5, `joystick still runs player 1 after the finger lifts and touches again (moved ${movedAgain.toFixed(2)})`);
        await page.evaluate(() => {
            const debug = window.rooftopRampage.debug;
            debug.setSimPaused(false);
        });

        /* 5. Landscape. */
        await page.setViewportSize({ width: 844, height: 390 });
        await page.waitForTimeout(1500);
        const wide = await box("#renderCanvas");
        check(Math.abs(wide.height - 390) <= 1 && Math.abs(wide.width / wide.height - 16 / 9) < 0.02,
            `landscape: canvas fills the height at 16:9 (${wide.width}x${wide.height})`);
        const wideStick = await box("#touchPad .touch-stick");
        check(wideStick && wideStick.y + wideStick.height <= 390, "landscape: joystick inside the screen");
        fs.writeFileSync(path.join(shotDir, "touch-landscape.png"), await page.screenshot());

        /* 6. Exit. */
        await page.locator("#stageExit").tap();
        await page.waitForTimeout(500);
        check(!(await page.evaluate(() => document.getElementById("stage").classList.contains("playing"))), "EXIT leaves play mode");
        check(errors.length === 0, `no page errors${errors.length ? " (" + errors.join("; ") + ")" : ""}`);
    } catch (e) {
        failures.push(e.stack || e.message);
    } finally {
        await browser.close();
        server.close();
    }
    console.log(`screenshots: ${path.join(shotDir, "touch-portrait.png")}, ${path.join(shotDir, "touch-landscape.png")}`);
    if (failures.length) {
        console.log("FAIL");
        failures.forEach((f) => console.log(`  ${f}`));
        process.exit(1);
    }
    console.log("PASS");
})();
