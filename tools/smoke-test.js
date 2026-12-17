#!/usr/bin/env node
/*
 * Smoke test for a production build: serves BUILD_DIR, loads the game in headless Chromium and plays
 * the title -> menu -> one-player match flow with keyboard and mouse input and toggles the CRT effect, once on
 * WebGPU (SwiftShader) and once with ?renderer=webgl. Then checks, on WebGPU, that a mouse click and an emulated
 * gamepad (connected after load, and present from page load) each leave the title screen.
 *
 * Usage: node tools/smoke-test.js [BUILD_DIR=dist] [SHOT_DIR=smoke-shots]
 *   npm run build && npm run smoke
 *
 * Fails (exit 1) on a page error, a failed or 4xx/5xx request, a console error, a sound that fails to
 * load, a step that leaves the canvas unchanged, a SOUND switch that is off after the first key press, a renderer
 * other than the one requested, or a request to cdn.babylonjs.com (Babylon's runtime GLSL-to-WGSL translators).
 * Headless Chromium starts audio without a user gesture, so gesture unlocking itself needs a real browser.
 * Screenshots of each step are written to SHOT_DIR.
 * Needs Playwright's Chromium: `npx playwright-core install chromium` if it is missing.
 */
const fs = require("fs");
const path = require("path");
const { chromium } = require("playwright-core");
const { serve } = require("./static-server");

const buildDir = path.resolve(process.argv[2] || "dist");
const shotDir = path.resolve(process.argv[3] || "smoke-shots");
const LOAD_WAIT_MS = 8000;
const TRANSITION_TIMEOUT_MS = 10000;
/* Mean per-channel difference (0-255) below which two frames count as unchanged: screen changes
   redraw most of the canvas, while gameplay moves 32x32 sprites and health bars. */
const SCREEN_CHANGE_THRESHOLD = 2;
const GAMEPLAY_CHANGE_THRESHOLD = 0.2;
/* Browser autoplay notices are expected: audio starts on the first user gesture. */
const IGNORED_CONSOLE = [/AudioContext was not allowed to start/];
/* Warnings the game logs when audio is missing. */
const AUDIO_FAILURE_WARNINGS = [/failed to load/, /Web Audio is unavailable/];

/* Mean per-channel difference between two PNG screenshots, decoded by the browser. */
async function frameDifference(page, a, b) {
    return page.evaluate(async ([a, b]) => {
        const load = (src) => new Promise((ok) => { const i = new Image(); i.onload = () => ok(i); i.src = "data:image/png;base64," + src; });
        const [ia, ib] = await Promise.all([load(a), load(b)]);
        const pixels = (img) => { const c = document.createElement("canvas"); c.width = img.width; c.height = img.height;
            const g = c.getContext("2d"); g.drawImage(img, 0, 0); return g.getImageData(0, 0, img.width, img.height).data; };
        const pa = pixels(ia), pb = pixels(ib);
        let sum = 0;
        for (let i = 0; i < pa.length; i += 4) {
            sum += Math.abs(pa[i] - pb[i]) + Math.abs(pa[i + 1] - pb[i + 1]) + Math.abs(pa[i + 2] - pb[i + 2]);
        }
        return sum / (pa.length / 4) / 3;
    }, [a.toString("base64"), b.toString("base64")]);
}

const slug = (text) => text.replace(/\s+/g, "-");

/* Init script that replaces navigator.getGamepads with one standard pad. Pressing a button on a pad that is not yet
   visible makes it visible and fires gamepadconnected, as browsers do on a pad's first press. */
function emulateGamepad(presentAtLoad) {
    return `(() => {
        const pad = { id: "Xbox 360 Controller (XInput STANDARD GAMEPAD)", index: 0, connected: true, mapping: "standard", timestamp: 0,
            buttons: Array.from({ length: 17 }, () => ({ pressed: false, touched: false, value: 0 })), axes: [0, 0, 0, 0] };
        let visible = ${presentAtLoad};
        navigator.getGamepads = () => [visible ? pad : null, null, null, null];
        window.__smokePad = {
            press(button, down) {
                pad.buttons[button] = { pressed: down, touched: down, value: down ? 1 : 0 };
                pad.timestamp++;
                if (!visible) {
                    visible = true;
                    const event = new Event("gamepadconnected");
                    event.gamepad = pad;
                    window.dispatchEvent(event);
                }
            }
        };
    })();`;
}

(async () => {
    if (!fs.existsSync(path.join(buildDir, "index.html"))) {
        console.error(`no index.html in ${buildDir}: run npm run build first`);
        process.exit(1);
    }
    fs.mkdirSync(shotDir, { recursive: true });
    const server = await serve(buildDir);
    const url = `http://127.0.0.1:${server.address().port}/`;
    /* SwiftShader provides both WebGL (through ANGLE) and WebGPU (through Vulkan) without a GPU. */
    const browser = await chromium.launch({ args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader",
        "--enable-unsafe-webgpu", "--enable-features=Vulkan", "--use-webgpu-adapter=swiftshader"] });
    const failures = [];

    /* Opens the game in a fresh page; failures are prefixed with the scenario name. */
    const openGame = async (scenario, initScript, renderer = "webgpu") => {
        const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
        const fail = (message) => failures.push(`${scenario}: ${message}`);
        page.on("pageerror", (e) => fail(`page error: ${e.message}`));
        page.on("requestfailed", (r) => fail(`request failed: ${r.url()} ${r.failure()?.errorText}`));
        page.on("response", (r) => { if (r.status() >= 400) fail(`HTTP ${r.status()}: ${r.url()}`); });
        page.on("request", (r) => { if (r.url().includes("cdn.babylonjs.com")) fail(`request to Babylon CDN: ${r.url()}`); });
        page.on("console", (m) => {
            if (m.type() === "error" && !IGNORED_CONSOLE.some((re) => re.test(m.text()))) fail(`console error: ${m.text()}`);
            if (m.type() === "warning" && AUDIO_FAILURE_WARNINGS.some((re) => re.test(m.text()))) fail(`audio: ${m.text()}`);
        });
        if (initScript) await page.addInitScript(initScript);
        await page.goto(renderer === "webgl" ? url + "?renderer=webgl" : url, { waitUntil: "load" });
        await page.waitForTimeout(LOAD_WAIT_MS);
        const canvas = page.locator("#renderCanvas");
        const used = await canvas.getAttribute("data-renderer");
        console.log(`${scenario}: renderer ${used}`);
        if (used !== renderer) fail(`renderer: expected ${renderer}, got ${used}`);
        const shot = async (name) => { const png = await canvas.screenshot(); fs.writeFileSync(path.join(shotDir, `${name}.png`), png); return png; };
        const expectChange = async (step, before, after, threshold) => {
            const diff = await frameDifference(page, before, after);
            console.log(`${scenario}, ${step}: frame difference ${diff.toFixed(2)}`);
            if (diff < threshold) fail(`${step}: canvas did not change (difference ${diff.toFixed(2)})`);
        };
        /* Screenshots until the canvas differs from BEFORE by THRESHOLD, for slow renderers and screen transitions. */
        const waitForChange = async (step, before, name, threshold = SCREEN_CHANGE_THRESHOLD) => {
            const deadline = Date.now() + TRANSITION_TIMEOUT_MS;
            let after, diff;
            do {
                await page.waitForTimeout(500);
                after = await shot(name);
                diff = await frameDifference(page, before, after);
            } while (diff < threshold && Date.now() < deadline);
            console.log(`${scenario}, ${step}: frame difference ${diff.toFixed(2)}`);
            if (diff < threshold) fail(`${step}: canvas did not change within ${TRANSITION_TIMEOUT_MS} ms (difference ${diff.toFixed(2)})`);
            return after;
        };
        const expectNoChange = async (step, before, after) => {
            const diff = await frameDifference(page, before, after);
            console.log(`${scenario}, ${step}: frame difference ${diff.toFixed(2)}`);
            if (diff >= SCREEN_CHANGE_THRESHOLD) fail(`${step}: screen changed before any input (difference ${diff.toFixed(2)})`);
        };
        return { page, canvas, shot, expectChange, waitForChange, expectNoChange, fail };
    };

    /* Keyboard: title -> menu -> one-player match -> fighting -> CRT switch, on each renderer. */
    for (const renderer of ["webgpu", "webgl"]) {
        const scenario = `keyboard ${renderer}`;
        const { page, canvas, shot, expectChange, waitForChange, fail } = await openGame(scenario, null, renderer);
        const name = (step) => `${slug(scenario)}-${step}`;
        const title = await shot(name("1-title"));
        const soundSwitch = () => page.$eval("#soundSwitch", (e) => e.getAttribute("aria-checked"));
        const soundBefore = await soundSwitch();

        /* The page, not the canvas, has focus here: a key press must still leave the title screen. */
        await page.keyboard.press("Enter");
        const menu = await waitForChange("key press on title", title, name("2-menu"));
        const soundAfter = await soundSwitch();
        console.log(`${scenario}, SOUND switch: ${soundBefore} before the first key press, ${soundAfter} after`);
        if (soundAfter !== "true") fail("SOUND switch: off after the first key press");

        const box = await canvas.boundingBox();
        await page.mouse.click(box.x + box.width * 0.5, box.y + box.height * 0.63);
        await waitForChange("One Player click", menu, name("3-match"));
        /* Let the match intro settle so the play check measures player movement. */
        await page.waitForTimeout(2000);
        const match = await shot(name("3-match"));

        for (let round = 0; round < 3; round++) {
            await page.keyboard.down("KeyD");
            await page.waitForTimeout(500);
            await page.keyboard.up("KeyD");
            for (const key of ["KeyJ", "KeyJ", "KeyJ", "KeyK", "Space", "KeyL", "ShiftLeft"]) {
                await page.keyboard.press(key);
                await page.waitForTimeout(200);
            }
        }
        const fought = await shot(name("4-fought"));
        await expectChange("keyboard play", match, fought, GAMEPLAY_CHANGE_THRESHOLD);

        await page.click("#crtSwitch");
        await waitForChange("CRT switch", fought, name("5-crt"));
        await page.close();
    }

    /* Mouse: a click on the title screen leaves it. */
    {
        const { page, canvas, shot, waitForChange } = await openGame("mouse");
        const title = await shot("mouse-1-title");
        const box = await canvas.boundingBox();
        await page.mouse.click(box.x + box.width * 0.5, box.y + box.height * 0.5);
        await waitForChange("click on title", title, "mouse-2-menu");
        await page.close();
    }

    /* Gamepads: an emulated standard pad, connected after load or present from page load, leaves the title on button A. */
    for (const presentAtLoad of [false, true]) {
        const scenario = presentAtLoad ? "gamepad present at load" : "gamepad connected after load";
        const { page, shot, waitForChange, expectNoChange } = await openGame(scenario, emulateGamepad(presentAtLoad));
        const title = await shot(`${slug(scenario)}-1-title`);
        await page.waitForTimeout(1000);
        await expectNoChange("title held without input", title, await shot(`${slug(scenario)}-2-held`));
        await page.evaluate(() => window.__smokePad.press(0, true));
        await page.waitForTimeout(300);
        await page.evaluate(() => window.__smokePad.press(0, false));
        await waitForChange("button A on title", title, `${slug(scenario)}-3-menu`);
        await page.close();
    }

    await browser.close();
    server.close();
    console.log(`screenshots: ${shotDir}`);
    if (failures.length) {
        console.error(`FAIL\n${failures.join("\n")}`);
        process.exit(1);
    }
    console.log("PASS");
})().catch((e) => { console.error(e); process.exit(1); });
