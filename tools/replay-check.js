#!/usr/bin/env node
/*
 * Two-client replay check for a test build (npm run build:test). Records a session played live, then replays the recording in two
 * fresh clients (one on WebGPU, one on WebGL, each in its own browser context) and checks that every tick's state
 * hash matches across the live run and both replays.
 *
 * The live run starts a one-player session from the menu with a mouse click and plays it in real time from the
 * keyboard: select on character and level select, then random held keys for SECONDS. Real-time play puts frame
 * timing, held keys and the CPU's decisions into the recording. Given RECORDING instead, the check skips the live
 * run and replays that file, such as one saved from a browser console with
 * `copy(JSON.stringify(rooftopRampage.debug.getRecording()))` after `rooftopRampage.debug.setRecordSessions(true)`.
 * Given a directory, it replays every .json recording in it: the regression set in tools/recordings/ (Git LFS).
 *
 * A recording's hashes are the simulation's behavior when it was recorded, so a deliberate change to the simulation
 * (tuning, a new state field) makes every recording diverge. --update then rewrites each recording's hashes from its
 * replay, after checking that the two clients agree with each other.
 *
 * Usage: node tools/replay-check.js [--update] [BUILD_DIR=dist-test] [RECORDING=-] [OUT=smoke-shots/replay-recording.json] [SECONDS=30]
 *   npm run build:test && npm run replay              live run, two replays
 *   npm run build:test && npm run replay:regression   every recording in tools/recordings/
 *
 * Writes a live run's recording to OUT. Exits 1 when a client diverges (printing the first tick that differs), when a
 * recording is empty or from another recording version, or on a page error. Needs Playwright's Chromium:
 * `npx playwright-core install chromium`.
 */
const fs = require("fs");
const path = require("path");
const { chromium } = require("playwright-core");
const { serve } = require("./static-server");

const update = process.argv.includes("--update");
const args = process.argv.slice(2).filter((a) => a !== "--update");
const buildDir = path.resolve(args[0] || "dist-test");
const recordingIn = args[1] && args[1] !== "-" ? path.resolve(args[1]) : null;
const outPath = path.resolve(args[2] || "smoke-shots/replay-recording.json");
const playSeconds = Number(args[3] || 30);
const LOAD_WAIT_MS = 8000;
const PLAY_KEYS = ["KeyD", "KeyD", "KeyA", "Space", "KeyJ", "KeyJ", "KeyK", "ShiftLeft", "KeyW", "KeyL"];

(async () => {
    if (!fs.existsSync(path.join(buildDir, "index.html"))) {
        console.error(`no index.html in ${buildDir}: run npm run build:test first`);
        process.exit(1);
    }
    const server = await serve(buildDir);
    const url = `http://127.0.0.1:${server.address().port}/`;
    const browser = await chromium.launch({ args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader",
        "--enable-unsafe-webgpu", "--enable-features=Vulkan", "--use-webgpu-adapter=swiftshader"] });
    const failures = [];

    /* Opens the game in a fresh browser context, past the title screen. */
    const openClient = async (name, renderer) => {
        const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
        const page = await context.newPage();
        page.on("pageerror", (e) => failures.push(`${name}: page error: ${e.message}`));
        await page.goto(url + (renderer === "webgl" ? "?renderer=webgl&mm=off" : "?mm=off"), { waitUntil: "load" });
        await page.waitForTimeout(LOAD_WAIT_MS);
        const used = await page.locator("#renderCanvas").getAttribute("data-renderer");
        if (used !== renderer) failures.push(`${name}: expected renderer ${renderer}, got ${used}`);
        await page.keyboard.press("Enter");
        await page.waitForTimeout(1000);
        return { page, context };
    };

    /* Replays RECORDING in a WebGPU and a WebGL client and compares every tick's hash with the recording's; with
       --update, a recording the clients agree on takes their hashes instead. */
    const checkRecording = async (label, recording, file) => {
        if (!recording || !recording.frames || recording.frames.length === 0) {
            failures.push(`${label}: the recording has no ticks`);
            return;
        }
        const replays = [];
        for (const renderer of ["webgpu", "webgl"]) {
            const name = `${label}, replay ${renderer}`;
            const { page, context } = await openClient(name, renderer);
            try {
                const hashes = await page.evaluate((r) => window.rooftopRampage.debug.replay(r), recording);
                const phase = await page.evaluate(() => window.rooftopRampage.debug.getPhase());
                console.log(`${name}: ${hashes.length} ticks, ending in ${phase}`);
                replays.push({ name, hashes });
            } catch (e) {
                failures.push(`${name}: ${e.message}`);
            }
            await context.close();
        }
        if (replays.length < 2) {
            return;
        }
        const firstDifference = (a, b) => recording.frames.findIndex((_, i) => a[i] !== b[i]);
        const between = firstDifference(replays[0].hashes, replays[1].hashes);
        if (between >= 0) {
            console.log(`${label}: the two replays diverge at tick ${between}`);
            failures.push(`${label}: the two replays diverge at tick ${between}`);
            return;
        }
        if (update && file) {
            const changed = firstDifference(replays[0].hashes, recording.hashes);
            recording.hashes = replays[0].hashes;
            fs.writeFileSync(file, JSON.stringify(recording));
            console.log(`${label}: ${changed < 0 ? "hashes unchanged" : `hashes rewritten (first change at tick ${changed})`}`);
            return;
        }
        for (const run of replays) {
            const tick = firstDifference(run.hashes, recording.hashes);
            if (tick < 0) {
                console.log(`${run.name}: matches the recording on all ${recording.frames.length} ticks`);
            } else {
                console.log(`${run.name}: diverges at tick ${tick} (${run.hashes[tick]} vs ${recording.hashes[tick]})`);
                failures.push(`${run.name} diverges from the recording at tick ${tick}`);
            }
        }
    };

    try {
        if (recordingIn && fs.statSync(recordingIn).isDirectory()) {
            const files = fs.readdirSync(recordingIn).filter((f) => f.endsWith(".json")).sort();
            if (files.length === 0) throw new Error(`no .json recordings in ${recordingIn}`);
            for (const f of files) {
                const file = path.join(recordingIn, f);
                const text = fs.readFileSync(file, "utf8");
                if (text.startsWith("version https://git-lfs")) {
                    failures.push(`${f}: an LFS pointer, not a recording: run git lfs pull`);
                    continue;
                }
                await checkRecording(f, JSON.parse(text), file);
            }
        } else if (recordingIn) {
            console.log(`recording: ${recordingIn}`);
            await checkRecording(path.basename(recordingIn), JSON.parse(fs.readFileSync(recordingIn, "utf8")), recordingIn);
        } else {
            const { page, context } = await openClient("live", "webgpu");
            await page.evaluate(() => window.rooftopRampage.debug.setRecordSessions(true));
            const box = await page.locator("#renderCanvas").boundingBox();
            await page.mouse.click(box.x + box.width * 0.5, box.y + box.height * 0.73);
            await page.waitForTimeout(1500);
            const holdKey = async (key, ms) => { await page.keyboard.down(key); await page.waitForTimeout(ms); await page.keyboard.up(key); };
            for (let i = 0; i < 2 && await page.evaluate(() => window.rooftopRampage.getMenu() !== null); i++) {
                await holdKey("KeyJ", 200);
                await page.waitForTimeout(300);
            }
            const end = Date.now() + playSeconds * 1000;
            while (Date.now() < end) {
                const key = PLAY_KEYS[Math.floor(Math.random() * PLAY_KEYS.length)];
                await holdKey(key, 50 + Math.floor(Math.random() * 400));
                await page.waitForTimeout(Math.floor(Math.random() * 150));
            }
            const recording = await page.evaluate(() => window.rooftopRampage.debug.getRecording());
            const phase = await page.evaluate(() => window.rooftopRampage.debug.getPhase());
            console.log(`live: ${recording ? recording.frames.length : 0} ticks recorded in ${playSeconds} s, ending in ${phase}`);
            await context.close();
            if (recording) {
                fs.mkdirSync(path.dirname(outPath), { recursive: true });
                fs.writeFileSync(outPath, JSON.stringify(recording));
                console.log(`recording written to ${outPath}`);
            }
            await checkRecording("live", recording, null);
        }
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
