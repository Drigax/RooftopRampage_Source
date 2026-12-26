#!/usr/bin/env node
/*
 * Smoke test for a test build (the production bundle with its debug hooks, npm run build:test): serves BUILD_DIR, loads the game in headless Chromium and plays
 * the title -> menu -> one-player match flow (with the CPU's palette giving way to player 1's) with keyboard and mouse input and toggles the CRT effect, once on
 * WebGPU (SwiftShader) and once with ?renderer=webgl; with WebGL it then mutes sound, reloads, and checks that the CRT
 * and SOUND switches kept their state through the reload and a key press; on WebGPU it then pauses (Escape and P), resumes, leaves for
 * character select and exits to the main menu from the pause menu, confirming with Enter, and starts One Player with
 * Enter. Then checks, on WebGPU, that a mouse click and an emulated
 * gamepad (connected after load, and present from page load) each leave the title screen, that the pad alone moves
 * the main menu's focus (skipping a disabled option), opens the credits and leaves them with A, Start and B, ignores
 * X as a select, and starts a session, and plays a two-player game
 * (keyboard and emulated gamepad, one menu player until the gamepad chooses Two Players and keeps player 1):
 * character select, level select by countdown, a lost stock, the getup attack and
 * the game's end, then the post-game menu (Character select beating Rematch, a locked character, palette clashes
 * resolved while hovering and cycling, the loser picking the level), each player pausing and resuming the second
 * game with only the pausing player choosing, and a keyboard Exit to the main menu.
 *
 * Usage: node tools/smoke-test.js [BUILD_DIR=dist-test] [SHOT_DIR=smoke-shots]
 *   npm run build:test && npm run smoke
 *
 * Fails (exit 1) on a page error, a failed or 4xx/5xx request, a console error, a sound that fails to
 * load, a step that leaves the canvas unchanged, a SOUND switch that is off after the first key press, a one-player
 * session other than player 1 in palette 1 against a CPU player 2 in palette 0 with no score, fighters not drawn from
 * their session palette's sheet, a stock, getup, game-end
 * or post-game state other than the expected one, a renderer
 * other than the one requested, or a request to cdn.babylonjs.com (Babylon's runtime GLSL-to-WGSL translators).
 * Headless Chromium starts audio without a user gesture, so gesture unlocking itself needs a real browser.
 * Screenshots of each step are written to SHOT_DIR.
 * Needs Playwright's Chromium: `npx playwright-core install chromium` if it is missing.
 */
const fs = require("fs");
const path = require("path");
const { chromium } = require("playwright-core");
const { serve } = require("./static-server");

const buildDir = path.resolve(process.argv[2] || "dist-test");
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
        console.error(`no index.html in ${buildDir}: run npm run build:test first`);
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
        await page.goto(url + (renderer === "webgl" ? "?renderer=webgl&mm=off" : "?mm=off"), { waitUntil: "load" });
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
        /* Menus poll input once a frame, so keys and buttons are held for several frames. */
        const holdKey = async (key) => { await page.keyboard.down(key); await page.waitForTimeout(200); await page.keyboard.up(key); await page.waitForTimeout(300); };
        const getMenu = () => page.evaluate(() => window.rooftopRampage.getMenu());
        return { page, canvas, shot, expectChange, waitForChange, expectNoChange, fail, holdKey, getMenu };
    };

    /* Keyboard: title -> menu -> one-player match -> fighting -> CRT switch, on each renderer. */
    for (const renderer of ["webgpu", "webgl"]) {
        const scenario = `keyboard ${renderer}`;
        const { page, canvas, shot, expectChange, waitForChange, fail, holdKey, getMenu } = await openGame(scenario, null, renderer);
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

        const sessionInMenu = await page.evaluate(() => window.rooftopRampage.getSession());
        if (sessionInMenu !== null) fail(`session: expected none in the menu, got ${JSON.stringify(sessionInMenu)}`);
        const box = await canvas.boundingBox();
        await page.mouse.click(box.x + box.width * 0.5, box.y + box.height * 0.73);
        await waitForChange("One Player click", menu, name("3-character-select"));
        /* Character select, then level select when player 1 is the picker (the CPU picks at once otherwise). */
        let openMenu = await getMenu();
        if (openMenu?.screen !== "characterSelect") fail(`One Player: expected character select, got ${JSON.stringify(openMenu)}`);
        /* The CPU chose the gunman in palette 1 at once. Hovering that palette moves the CPU to the free palette 0,
           moving off gives it palette 1 back, and choosing it keeps the CPU on palette 0. */
        const cpuYields = async (step, key, human, cpu) => {
            await holdKey(key);
            const m = await getMenu();
            const ok = m?.palettes[0] === human && m.palettes[1] === cpu;
            console.log(`${scenario}, ${step}: ${ok ? "ok" : "FAILED"} ${JSON.stringify(m?.palettes)}`);
            if (!ok) fail(`${step}: expected palettes [${human}, ${cpu}], got ${JSON.stringify(m)}`);
        };
        await cpuYields("the CPU gives way to a hovered palette", "KeyW", 1, 0);
        await cpuYields("the CPU takes its palette back", "KeyS", 0, 1);
        await cpuYields("the CPU gives way again", "KeyW", 1, 0);
        await holdKey("KeyJ");
        openMenu = await getMenu();
        if (openMenu?.screen === "levelSelect") await holdKey("KeyJ");
        openMenu = await getMenu();
        if (openMenu !== null) fail(`menus: expected the match after level select, got ${JSON.stringify(openMenu)}`);
        const session = await page.evaluate(() => window.rooftopRampage.getSession());
        console.log(`${scenario}, session: ${JSON.stringify(session)}`);
        const sessionPlayers = session?.players || [];
        if (sessionPlayers.length !== 2 || sessionPlayers[0].isCpu || !sessionPlayers[1].isCpu
            || sessionPlayers[0].palette !== 1 || sessionPlayers[1].palette !== 0 || sessionPlayers.some((p) => p.score !== 0)) {
            fail(`session: expected player 1 in palette 1 against a CPU player 2 in palette 0, scores 0; got ${JSON.stringify(session)}`);
        }
        /* Let the match intro settle so the play check measures player movement. */
        await page.waitForTimeout(2000);
        /* Both fighters are drawn: each sprite visible, standing on its player's simulation position, from its session palette's sheet. */
        const views = await page.evaluate(() => ({ views: window.rooftopRampage.debug.getPlayerViews(), state: window.rooftopRampage.getMatchState() }));
        const drawn = views.views.length === 2 && views.views.every((v, i) => v.visible && Math.abs(v.x - views.state.players[i].x) < 0.001
            && v.sheet === `GunmanPalette${sessionPlayers[i].palette}SpriteManager`);
        console.log(`${scenario}, fighters drawn: ${drawn ? "ok" : "FAILED"} ${JSON.stringify(views.views.map((v) => ({ visible: v.visible, x: v.x, y: v.y, sheet: v.sheet })))}`);
        if (!drawn) fail(`fighters: expected both sprites visible at their players' positions in their session palettes, got ${JSON.stringify(views)}`);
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

        if (renderer === "webgpu") {
            /* Pause: Escape opens the pause menu with the fighters frozen, Escape resumes, Character select leaves the
               game for character select, and P then Exit returns to the main menu. */
            const pauseStep = (step, ok, detail) => {
                console.log(`${scenario}, ${step}: ${ok ? "ok" : "FAILED"} ${JSON.stringify(detail)}`);
                if (!ok) fail(`${step}: ${JSON.stringify(detail)}`);
            };
            const xs = () => page.evaluate(() => window.rooftopRampage.getMatchState().players.map((p) => p.x));
            await holdKey("Escape");
            let m = await getMenu();
            const frozen = await xs();
            await page.waitForTimeout(600);
            const later = await xs();
            await shot(name("6-paused"));
            pauseStep("Escape pauses on Resume", m?.screen === "pause" && m.choices[0].hovered === 0, m);
            pauseStep("fighters frozen while paused", frozen.every((x, i) => x === later[i]), { frozen, later });
            await holdKey("Escape");
            m = await getMenu();
            pauseStep("Escape resumes", m === null, m);
            await holdKey("Escape");
            await holdKey("KeyS");
            await holdKey("Enter");
            m = await getMenu();
            pauseStep("Character select (Enter) leaves the game", m?.screen === "characterSelect", m);
            await holdKey("Enter");
            if ((await getMenu())?.screen === "levelSelect") await holdKey("KeyJ");
            m = await getMenu();
            pauseStep("back in a game", m === null, m);
            await holdKey("KeyP");
            await holdKey("KeyS");
            await holdKey("KeyS");
            await holdKey("Enter");
            const after = await page.evaluate(() => ({ session: window.rooftopRampage.getSession(), focus: window.rooftopRampage.getMenuFocus() }));
            pauseStep("P then Exit (Enter) returns to the main menu", after.session === null && after.focus?.screen === "mainMenu", after);
            await holdKey("Enter");
            m = await getMenu();
            pauseStep("Enter on One Player starts a session", m?.screen === "characterSelect", m);
        }
        if (renderer === "webgl") {
            /* Persistence: with the CRT switch on and sound muted, a reload keeps both, even after a key press. */
            const switches = () => page.evaluate(() => ({ crt: document.querySelector("#crtSwitch").getAttribute("aria-checked"),
                sound: document.querySelector("#soundSwitch").getAttribute("aria-checked") }));
            await page.click("#soundSwitch");
            const before = await switches();
            await page.reload({ waitUntil: "load" });
            await page.waitForTimeout(LOAD_WAIT_MS);
            await page.keyboard.press("Enter");
            await page.waitForTimeout(500);
            const after = await switches();
            const kept = before.crt === "true" && before.sound === "false" && after.crt === "true" && after.sound === "false";
            console.log(`${scenario}, switches kept across a reload: ${kept ? "ok" : "FAILED"} ${JSON.stringify({ before, after })}`);
            if (!kept) fail(`switches kept across a reload: ${JSON.stringify({ before, after })}`);
        }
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
        const { page, shot, waitForChange, expectNoChange, fail } = await openGame(scenario, emulateGamepad(presentAtLoad));
        const title = await shot(`${slug(scenario)}-1-title`);
        await page.waitForTimeout(1000);
        await expectNoChange("title held without input", title, await shot(`${slug(scenario)}-2-held`));
        await page.evaluate(() => window.__smokePad.press(0, true));
        await page.waitForTimeout(300);
        await page.evaluate(() => window.__smokePad.press(0, false));
        await waitForChange("button A on title", title, `${slug(scenario)}-3-menu`);
        if (presentAtLoad) {
            /* The pad alone walks the main menu: D-pad down skips the disabled Two Players to Credits, A opens the credits
               on Back, A returns to the main menu on One Player, Start (pause) and B (back) also go back from the
               credits, X does not select, and A starts a one-player session. */
            const pad = async (button) => {
                await page.evaluate((b) => window.__smokePad.press(b, true), button);
                await page.waitForTimeout(300);
                await page.evaluate((b) => window.__smokePad.press(b, false), button);
                await page.waitForTimeout(300);
            };
            const focusStep = async (step, button, expected) => {
                if (button !== null) await pad(button);
                const focus = await page.evaluate(() => window.rooftopRampage.getMenuFocus());
                const ok = focus?.screen === expected[0] && focus.button === expected[1];
                console.log(`${scenario}, ${step}: ${ok ? "ok" : "FAILED"} ${JSON.stringify(focus)}`);
                if (!ok) fail(`${step}: expected ${expected.join(" on ")}, got ${JSON.stringify(focus)}`);
            };
            await focusStep("main menu opens on One Player", null, ["mainMenu", "Button_OnePlayer"]);
            await focusStep("D-pad down skips disabled Two Players", 13, ["mainMenu", "Button_Credits"]);
            await focusStep("A opens credits on Back", 0, ["credits", "CreditsBackButton"]);
            await shot(`${slug(scenario)}-4-credits`);
            await focusStep("A returns to the main menu", 0, ["mainMenu", "Button_OnePlayer"]);
            await focusStep("D-pad down to Credits again", 13, ["mainMenu", "Button_Credits"]);
            await focusStep("A opens credits again", 0, ["credits", "CreditsBackButton"]);
            await focusStep("Start goes back to the main menu", 9, ["mainMenu", "Button_OnePlayer"]);
            await focusStep("D-pad down to Credits a third time", 13, ["mainMenu", "Button_Credits"]);
            await focusStep("A opens credits a third time", 0, ["credits", "CreditsBackButton"]);
            await focusStep("B (right face button) goes back", 1, ["mainMenu", "Button_OnePlayer"]);
            await focusStep("X (left face button) does not select", 2, ["mainMenu", "Button_OnePlayer"]);
            await focusStep("D-pad up stays on One Player", 12, ["mainMenu", "Button_OnePlayer"]);
            await pad(0);
            const m = await page.evaluate(() => window.rooftopRampage.getMenu());
            const ok = m?.screen === "characterSelect";
            console.log(`${scenario}, A starts One Player: ${ok ? "ok" : "FAILED"} ${JSON.stringify(m?.screen)}`);
            if (!ok) fail(`A on One Player: expected character select, got ${JSON.stringify(m)}`);
        }
        await page.close();
    }

    /* Stocks: player 1 loses a stock next to player 2, gets up with the getup attack, then loses the last stock. */
    {
        const scenario = "stocks";
        const { page, canvas, shot, waitForChange, fail, holdKey, getMenu } = await openGame(scenario, emulateGamepad(true));
        const padPress = async (button) => {
            await page.evaluate((b) => window.__smokePad.press(b, true), button);
            await page.waitForTimeout(300);
            await page.evaluate((b) => window.__smokePad.press(b, false), button);
            await page.waitForTimeout(300);
        };
        const name = (step) => `${slug(scenario)}-${step}`;
        const state = () => page.evaluate(() => window.rooftopRampage.getMatchState());
        /* Player timers count capped frame time, so headless rendering at 15 fps slows them; poll instead of sleeping. */
        const waitForState = async (predicate, timeoutMs) => {
            const deadline = Date.now() + timeoutMs;
            let s = await state();
            while (!predicate(s) && Date.now() < deadline) {
                await page.waitForTimeout(100);
                s = await state();
            }
            return s;
        };
        const expect = (step, ok, detail) => {
            console.log(`${scenario}, ${step}: ${ok ? "ok" : "FAILED"} ${JSON.stringify(detail)}`);
            if (!ok) fail(`${step}: ${JSON.stringify(detail)}`);
        };
        const title = await shot(name("1-title"));
        await page.keyboard.press("Enter");
        const menu = await waitForChange("key press on title", title, name("2-menu"));
        /* The keyboard and the gamepad are one player on the menu, and Two Players splits them. The gamepad moves the
           focus down to Two Players and confirms, so it stays player 1 and the keyboard becomes player 2. */
        const joined = await page.evaluate(() => ({ players: window.rooftopRampage.getMatchState().players.length, focus: window.rooftopRampage.getMenuFocus() }));
        expect("keyboard and gamepad are one menu player", joined.players === 1 && joined.focus?.button === "Button_OnePlayer", joined);
        await padPress(13);
        const moved = await page.evaluate(() => window.rooftopRampage.getMenuFocus());
        expect("gamepad moves the focus to Two Players", moved?.button === "Button_TwoPlayers", moved);
        await padPress(0);
        await waitForChange("Two Players from the gamepad", menu, name("3-character-select"));
        let m = await getMenu();
        expect("character select opens on the gunman", m?.screen === "characterSelect" && m.choices.every((c) => c.hovered === 0)
            && m.palettes[0] === 0 && m.palettes[1] === 1, m);
        /* Player 1 is the gamepad, which chose Two Players; player 2 the keyboard. Both confirm; level select's countdown picks. */
        await padPress(0);
        await holdKey("KeyJ");
        m = await getMenu();
        await shot(name("3-level-select"));
        expect("level select after both players choose", m?.screen === "levelSelect", m);
        const menuClosed = async (timeoutMs) => {
            const deadline = Date.now() + timeoutMs;
            while ((await getMenu()) !== null && Date.now() < deadline) await page.waitForTimeout(200);
            return getMenu();
        };
        m = await menuClosed(15000);
        expect("level select countdown starts the game", m === null, m);
        await page.waitForTimeout(2000);
        const session = await page.evaluate(() => window.rooftopRampage.getSession());
        expect("two-player session", session?.players.length === 2 && session.players.every((p) => !p.isCpu), session);

        await page.evaluate(() => { window.rooftopRampage.debug.placePlayer(0, 0); window.rooftopRampage.debug.placePlayer(1, 0.6); });
        await page.waitForTimeout(300);
        await page.evaluate(() => window.rooftopRampage.debug.knockOut(0));
        let s = await state();
        expect("first stock lost", s.players[0].stocks === 1 && s.players[0].dead && s.players[1].stocks === 2, s);

        s = await waitForState((s) => !s.players[0].dead, 40000);
        for (let i = 0; i < 3; i++) await shot(name(`4-getup-${i}`));
        const separated = (s) => Math.abs(s.players[0].x - s.players[1].x) >= 3.99;
        s = await waitForState(separated, 15000);
        expect("getup attack", !s.players[0].dead && s.players[0].health === 10000 && s.players[1].health === 10000
            && separated(s), { separation: Math.abs(s.players[0].x - s.players[1].x), ...s });

        /* Player 2 gets up with player 1 pinned against the right wall: player 1 cannot be knocked 4 units away,
           so it is moved to the far side of player 2. */
        await page.evaluate(() => { window.rooftopRampage.debug.placePlayer(1, 6.3); window.rooftopRampage.debug.placePlayer(0, 7.3); });
        await page.waitForTimeout(300);
        await page.evaluate(() => window.rooftopRampage.debug.knockOut(1));
        s = await waitForState((s) => !s.players[1].dead, 40000);
        s = await waitForState(separated, 15000);
        expect("getup attack against a wall", separated(s) && s.players[0].x < s.players[1].x && s.players[1].stocks === 1,
            { separation: Math.abs(s.players[0].x - s.players[1].x), ...s });

        await page.evaluate(() => window.rooftopRampage.debug.knockOut(0));
        s = await waitForState((s) => s.showingResult, 10000);
        const result = await page.evaluate(() => window.rooftopRampage.getSession());
        await shot(name("5-result"));
        expect("game end", s.showingResult && s.players[0].stocks === 0 && s.players[1].stocks === 1 && result.players[0].score === 0
            && result.players[1].score === 1 && result.levelPicker === 0 && result.gamesPlayed === 1, { ...s, session: result });

        let pg = await getMenu();
        expect("post-game menu opens on Rematch", pg?.screen === "postGame" && pg.choices.every((c) => c.hovered === 0 && c.selected === null) && pg.timeLeft > 8, pg);

        /* Player 1 (the gamepad) picks Rematch, player 2 (the keyboard) Character select, which wins. */
        await padPress(0);
        pg = await getMenu();
        await shot(name("6-post-game"));
        expect("gamepad selects Rematch", pg?.choices[0].selected === 0 && pg.choices[1].selected === null, pg);
        await holdKey("KeyS");
        await holdKey("KeyJ");
        m = await getMenu();
        expect("character select beats rematch", m?.screen === "characterSelect" && m.choices.every((c) => c.hovered === 0)
            && m.palettes[0] === 0 && m.palettes[1] === 1, m);

        /* Player 1 (pad) chooses the gunman in palette 0. Player 2 (keyboard) cannot pick the locked bowyer, asks for
           palette 0 on that one-palette tile, and moving back onto the gunman shows the free palette 1 while keeping
           the preference; cycling skips the taken palette, and player 2 chooses palette 1. */
        await padPress(0);
        await holdKey("KeyD");
        await holdKey("KeyD");
        await holdKey("KeyJ");
        m = await getMenu();
        await shot(name("7-character-select"));
        expect("locked character cannot be selected", m?.choices[0].selected === 0 && m.choices[1].hovered === 2 && m.choices[1].selected === null, m);
        await holdKey("KeyW");
        await holdKey("KeyA");
        await holdKey("KeyA");
        m = await getMenu();
        expect("a palette another player chose shows the free one", m?.choices[1].hovered === 0 && m.palettes[1] === 1 && m.preferred[1] === 0, m);
        await holdKey("KeyD");
        m = await getMenu();
        expect("moving off the clash shows the preferred palette again", m?.choices[1].hovered === 1 && m.palettes[1] === 0, m);
        await holdKey("KeyA");
        await holdKey("KeyW");
        m = await getMenu();
        expect("cycling skips the taken palette", m?.choices[1].hovered === 0 && m.palettes[1] === 1, m);
        await holdKey("KeyJ");
        m = await getMenu();
        const sessionAfterSelect = await page.evaluate(() => window.rooftopRampage.getSession());
        expect("palettes resolve without a clash", m?.screen === "levelSelect" && m.choosers[0] === 0
            && sessionAfterSelect.players[0].palette === 0 && sessionAfterSelect.players[1].palette === 1, { menu: m, session: sessionAfterSelect });
        /* Player 1 lost, so player 1 picks the level. */
        await padPress(0);
        m = await menuClosed(3000);
        s = await state();
        await shot(name("8-second-game"));
        expect("second game starts", m === null && s.players.every((p) => p.stocks === 2 && !p.dead && p.health === 10000), s);

        /* Either player pauses a two-player game, and only the one who paused chooses on the pause menu. */
        await holdKey("Escape");
        m = await getMenu();
        expect("player 2 (keyboard) pauses", m?.screen === "pause" && m.choosers.length === 1 && m.choosers[0] === 1, m);
        await padPress(9);
        m = await getMenu();
        expect("player 1 cannot resume player 2's pause", m?.screen === "pause", m);
        await holdKey("Escape");
        m = await getMenu();
        expect("player 2 resumes", m === null, m);
        await padPress(9);
        m = await getMenu();
        expect("player 1 (gamepad Start) pauses", m?.screen === "pause" && m.choosers[0] === 0, m);
        await padPress(1);
        m = await getMenu();
        expect("player 1 resumes with Back", m === null, m);

        /* Second game: player 1 loses both stocks; player 2 (the keyboard) moves down to Exit and confirms with J. */
        await page.evaluate(() => window.rooftopRampage.debug.knockOut(0));
        await waitForState((s) => s.players[0].dead, 5000);
        await waitForState((s) => !s.players[0].dead, 40000);
        await page.evaluate(() => window.rooftopRampage.debug.knockOut(0));
        s = await waitForState((s) => s.showingResult, 10000);
        expect("second game ends", s.showingResult, s);
        await holdKey("KeyS");
        await holdKey("KeyS");
        pg = await getMenu();
        expect("keyboard moves to Exit", pg?.choices[1].hovered === 2 && pg.choices[1].selected === null, pg);
        await holdKey("KeyJ");
        await page.waitForTimeout(1500);
        const afterExit = await page.evaluate(() => window.rooftopRampage.getSession());
        s = await state();
        await shot(name("9-exit"));
        expect("Exit returns to the main menu with the devices joined again", afterExit === null && !s.showingResult && s.players.length === 1, { session: afterExit, ...s });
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
