#!/usr/bin/env node
/*
 * Compares how two test builds draw the same fight, screenshot by screenshot: for checking that a change to how
 * fighters are drawn leaves every pixel as it was.
 *
 * Each build is opened on WebGPU and on WebGL. The page starts a two-gunman session (palettes 0 and 1), places the
 * players, then steps a fixed script of walking, jumping, attacks and shots with the real-time loop paused. Every
 * STEP ticks it waits for three rendered frames and screenshots the canvas in both builds. The CRT effect is off,
 * so screenshots hold the fighters' pixels as drawn. The script avoids moves whose tint or flash follows the wall clock
 * (the dash, the launcher, the getup attack, the wall run).
 *
 * Usage: node tools/sprite-parity-check.js BASE_DIR CANDIDATE_DIR [OUT=smoke-shots/parity] [STEP=6]
 *   git worktree add ../rr-base HEAD && (cd ../rr-base && ln -s ../RooftopRampage_Source/node_modules && npm run build:test)
 *   npm run build:test && node tools/sprite-parity-check.js ../rr-base/dist-test dist-test
 *
 * Prints, per renderer, the number of screenshots compared and any that differ, with the count and bounding box of
 * the differing pixels; writes both screenshots of each differing pair to OUT. Exits 1 on any difference or page
 * error. Needs Playwright's Chromium: `npx playwright-core install chromium`.
 */
const fs = require("fs");
const path = require("path");
const { chromium } = require("playwright-core");
const { serve } = require("./static-server");

const baseDir = path.resolve(process.argv[2] || "");
const candidateDir = path.resolve(process.argv[3] || "");
const outDir = path.resolve(process.argv[4] || "smoke-shots/parity");
const stepTicks = Number(process.argv[5] || 6);
const LOAD_WAIT_MS = 8000;

/* Runs in the page: starts the session and places the players. Returns the players' palettes. */
function startFight() {
    const debug = window.rooftopRampage.debug;
    const CONFIRM = 64;
    const idle = { x: 0, y: 0, buttons: 0 };
    debug.setSimPaused(true);
    debug.beginSession(2, 11);
    for (let i = 0; i < 400 && debug.getPhase() !== "Battle"; i++) {
        const press = { x: 0, y: 0, buttons: i % 10 === 5 ? CONFIRM : 0 };
        debug.stepSim([press, press]);
    }
    for (let i = 0; i < 240; i++) debug.stepSim([idle, idle]);
    debug.placePlayer(0, -2.5);
    debug.placePlayer(1, 1.5);
    for (let i = 0; i < 30; i++) debug.stepSim([idle, idle]);
    return { phase: debug.getPhase(), palettes: debug.getPlayerViews().map((v) => v.palette) };
}

/* Runs in the page: steps ticks FROM..TO of the script. */
function stepFight([from, to]) {
    const debug = window.rooftopRampage.debug;
    const JUMP = 1, LIGHT = 4, MEDIUM = 8;
    const idle = { x: 0, y: 0, buttons: 0 };
    const tap = (t, at, buttons, x = 0, y = 0) => (t === at ? { x, y, buttons } : null);
    const p1 = (t) => tap(t, 30, JUMP) || tap(t, 70, LIGHT) || tap(t, 78, LIGHT) || tap(t, 86, LIGHT) || tap(t, 120, MEDIUM)
        || tap(t, 160, MEDIUM, 0, 127) || tap(t, 200, JUMP) || tap(t, 210, LIGHT)
        || (t < 25 || (t >= 100 && t < 115) ? { x: 127, y: 0, buttons: 0 } : t >= 230 && t < 250 ? { x: -127, y: 0, buttons: 0 } : idle);
    const p2 = (t) => tap(t, 40, JUMP, -127) || tap(t, 90, LIGHT) || tap(t, 140, MEDIUM) || tap(t, 180, JUMP)
        || (t < 20 || (t >= 150 && t < 170) ? { x: -127, y: 0, buttons: 0 } : t >= 240 && t < 255 ? { x: 127, y: 0, buttons: 0 } : idle);
    for (let t = from; t < to; t++) debug.stepSim([p1(t), p2(t)]);
    return debug.getPlayerViews().map((v) => ({ cell: v.simFrame, x: v.simX, y: v.simY, mirrored: v.spriteMirrored }));
}

/* Runs in the page: the number and bounding box of pixels that differ between two PNG screenshots. */
async function comparePngs([a, b]) {
    const load = (src) => new Promise((ok) => { const i = new Image(); i.onload = () => ok(i); i.src = "data:image/png;base64," + src; });
    const [ia, ib] = await Promise.all([load(a), load(b)]);
    const pixels = (img) => { const c = document.createElement("canvas"); c.width = img.width; c.height = img.height;
        const g = c.getContext("2d"); g.drawImage(img, 0, 0); return g.getImageData(0, 0, img.width, img.height).data; };
    if (ia.width !== ib.width || ia.height !== ib.height) return { count: -1 };
    const pa = pixels(ia), pb = pixels(ib);
    let count = 0, x0 = Infinity, y0 = Infinity, x1 = -1, y1 = -1;
    for (let i = 0; i < pa.length; i += 4) {
        if (pa[i] !== pb[i] || pa[i + 1] !== pb[i + 1] || pa[i + 2] !== pb[i + 2]) {
            const x = (i / 4) % ia.width, y = Math.floor(i / 4 / ia.width);
            count++; x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y);
        }
    }
    return { count, box: count ? [x0, y0, x1, y1] : null };
}

(async () => {
    for (const dir of [baseDir, candidateDir]) {
        if (!fs.existsSync(path.join(dir, "index.html"))) {
            console.error(`no index.html in ${dir}: build both with npm run build:test`);
            process.exit(1);
        }
    }
    fs.mkdirSync(outDir, { recursive: true });
    const servers = await Promise.all([serve(baseDir), serve(candidateDir)]);
    const urls = servers.map((s) => `http://127.0.0.1:${s.address().port}/`);
    const browser = await chromium.launch({ args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader",
        "--enable-unsafe-webgpu", "--enable-features=Vulkan", "--use-webgpu-adapter=swiftshader"] });
    const failures = [];

    const open = async (url, renderer, label) => {
        const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
        const page = await context.newPage();
        page.on("pageerror", (e) => failures.push(`${label} ${renderer}: page error: ${e.message}`));
        await page.addInitScript(() => window.sessionStorage.setItem("rooftopRampage.crt", "0"));
        await page.goto(url + (renderer === "webgl" ? "?renderer=webgl&mm=off" : "?mm=off"), { waitUntil: "load" });
        await page.waitForTimeout(LOAD_WAIT_MS);
        const used = await page.locator("#renderCanvas").getAttribute("data-renderer");
        if (used !== renderer) failures.push(`${label}: expected renderer ${renderer}, got ${used}`);
        return { page, context };
    };
    const frames = (page) => page.evaluate(() => new Promise((ok) => {
        let n = 0;
        const next = () => (++n >= 3 ? ok() : requestAnimationFrame(next));
        requestAnimationFrame(next);
    }));

    for (const renderer of ["webgpu", "webgl"]) {
        const [base, candidate] = [await open(urls[0], renderer, "base"), await open(urls[1], renderer, "candidate")];
        const starts = [await base.page.evaluate(startFight), await candidate.page.evaluate(startFight)];
        console.log(`${renderer}: base ${JSON.stringify(starts[0])}, candidate ${JSON.stringify(starts[1])}`);
        if (starts.some((s) => s.phase !== "Battle")) failures.push(`${renderer}: a build did not reach the battle`);
        let compared = 0, differing = 0;
        for (let t = 0; t < 264; t += stepTicks) {
            const views = [await base.page.evaluate(stepFight, [t, t + stepTicks]), await candidate.page.evaluate(stepFight, [t, t + stepTicks])];
            if (JSON.stringify(views[0]) !== JSON.stringify(views[1])) {
                failures.push(`${renderer} tick ${t + stepTicks}: the builds' simulations differ: ${JSON.stringify(views)}`);
                break;
            }
            await Promise.all([frames(base.page), frames(candidate.page)]);
            const shots = [await base.page.locator("#renderCanvas").screenshot(), await candidate.page.locator("#renderCanvas").screenshot()];
            const diff = await base.page.evaluate(comparePngs, shots.map((s) => s.toString("base64")));
            compared++;
            if (diff.count !== 0) {
                differing++;
                const name = `${renderer}-tick${t + stepTicks}`;
                fs.writeFileSync(path.join(outDir, `${name}-base.png`), shots[0]);
                fs.writeFileSync(path.join(outDir, `${name}-candidate.png`), shots[1]);
                console.log(`  tick ${t + stepTicks}: ${diff.count} pixels differ in ${JSON.stringify(diff.box)}, fighters ${JSON.stringify(views[0])}`);
            }
        }
        console.log(`${renderer}: ${compared} screenshots compared, ${differing} differ`);
        if (differing) failures.push(`${renderer}: ${differing} of ${compared} screenshots differ (pairs in ${outDir})`);
        await base.context.close();
        await candidate.context.close();
    }
    await browser.close();
    servers.forEach((s) => s.close());
    if (failures.length) {
        console.log("FAIL\n  " + failures.join("\n  "));
        process.exit(1);
    }
    console.log("PASS: every screenshot matches");
})();
