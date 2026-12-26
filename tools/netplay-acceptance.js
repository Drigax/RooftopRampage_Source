#!/usr/bin/env node
/*
 * Netplay acceptance suite for a test build (npm run build:test): pages in headless Chromium connect to the matchmaking
 * server from the main menu, find each other, connect over WebRTC (loopback, host candidates) with the server relaying
 * the signalling, and play. The server is started in this process from server/src/server.js, or with --server URL the
 * suite uses a running one (such as the deployed wss://rrmm.nicklowbar.com/, which accepts http://127.0.0.1 page
 * origins); pages get the server through the ?mm= parameter. Counts are checked as differences, so other players on a
 * shared server only make a count check flaky.
 *
 * Scenarios, each on fresh pages:
 *   menu         The main menu shows the player count, and a second page raises it by one. Online is disabled until a
 *                local player joins, then enabled; One Player stays the focused button.
 *   two-local    A keyboard and one gamepad are one local player: Online and Two Players are enabled. With a second
 *                gamepad there are two local players and Online is disabled.
 *   ui           Both pages choose Online from the menu (W, then Enter): the online screen shows the search and the
 *                other page's count shows one searching; both pages then reach character select in a netplay session.
 *                One tab closes: the other ends with reason "left", back on the main menu with "OPPONENT LEFT".
 *   cancel       A page chooses Online, then Escape: back on the main menu, and the server's searching count drops.
 *   play         Both pages play with scripted input. The server ends the match once both report connected. After
 *                SECONDS: both in a battle, the hashes of every confirmed tick both hold match, no desync, round trip
 *                measured over the data channel.
 *   exit         Player 2 is knocked out until the battle ends; the host chooses Exit on the post-game menu. Both
 *                peers end with reason "exit" from the same simulation tick.
 *   unreachable  A page whose server has nothing listening shows OFFLINE, with Online disabled.
 *
 * Usage: node tools/netplay-acceptance.js [BUILD_DIR=dist-test] [SECONDS=15] [--server URL] [--shots DIR] [SCENARIO...]
 *
 * --shots saves menu-two-online.png (the main menu with two pages connected) and online-searching.png.
 *
 * Exits 1 on a failed check or a page error. Needs Playwright's Chromium (`npx playwright-core install chromium`)
 * and, for the in-process server, `npm ci` in server/.
 */
const path = require("path");
const { chromium } = require("playwright-core");
const { serve } = require("./static-server");

const args = process.argv.slice(2);
const serverFlag = args.indexOf("--server");
const externalServer = serverFlag >= 0 ? args.splice(serverFlag, 2)[1] : null;
const shotsFlag = args.indexOf("--shots");
const shotDir = shotsFlag >= 0 ? path.resolve(args.splice(shotsFlag, 2)[1]) : null;
const buildDir = path.resolve(args[0] || "dist-test");
const seconds = Number(args[1] || 15);
const only = args.slice(2);
const SILENCE_MS = 5000;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(test, ms) {
    for (let waited = 0; waited < ms; waited += 250) {
        if (await test()) return true;
        await wait(250);
    }
    return test();
}

/* Init script: COUNT standard gamepads present from page load; __pad.press(button, down, pad = 0) presses their buttons. */
const gamepads = (count) => `(() => {
    const pads = Array.from({ length: ${count} }, (_, index) => ({ id: "Xbox 360 Controller (XInput STANDARD GAMEPAD)", index,
        connected: true, mapping: "standard", timestamp: 0,
        buttons: Array.from({ length: 17 }, () => ({ pressed: false, touched: false, value: 0 })), axes: [0, 0, 0, 0] }));
    navigator.getGamepads = () => [0, 1, 2, 3].map((i) => pads[i] || null);
    window.__pad = { press(button, down, index = 0) { const pad = pads[index]; pad.buttons[button] = { pressed: down, touched: down, value: down ? 1 : 0 }; pad.timestamp++; } };
})();`;

/* Opens the game with the matchmaking server MM_URL and GAMEPADS emulated pads; with JOIN, presses Enter so the
   keyboard player joins. */
async function openPage(env, label, { join = true, mmUrl = env.mmUrl, gamepads: padCount = 0 } = {}) {
    const context = await env.browser.newContext({ viewport: { width: 640, height: 480 } });
    if (padCount) await context.addInitScript(gamepads(padCount));
    const page = await context.newPage();
    page.on("pageerror", (e) => env.failures.push(`${label} page error: ${e.message}`));
    await page.goto(`${env.pageUrl}&mm=${encodeURIComponent(mmUrl)}`, { waitUntil: "load" });
    await page.waitForFunction(() => window.rooftopRampage && window.rooftopRampage.net, null, { timeout: 30000 });
    await page.waitForTimeout(6000);
    if (join) {
        await page.keyboard.press("Enter");
        await page.waitForTimeout(500);
    }
    return page;
}

const net = (page, fn, arg) => page.isClosed() ? Promise.resolve(null) : page.evaluate(fn, arg);
const stats = (page) => net(page, () => window.rooftopRampage.net.stats());
const status = (page) => net(page, () => window.rooftopRampage.net.onlineStatus());
const lastEnd = (page) => net(page, () => window.rooftopRampage.net.lastEnd());
const lobby = (page) => net(page, () => window.rooftopRampage.net.lobby());
const focus = (page) => net(page, () => window.rooftopRampage.getMenuFocus());
const phase = (page) => net(page, () => window.rooftopRampage.debug.getPhase());
/* Holds KEY for 150 ms: the menus sample input once a frame, so a press shorter than a frame can be missed. */
async function tap(page, key) {
    await page.keyboard.down(key);
    await page.waitForTimeout(150);
    await page.keyboard.up(key);
    await page.waitForTimeout(100);
}
async function shot(page, name) {
    if (!shotDir) return;
    require("fs").mkdirSync(shotDir, { recursive: true });
    await page.locator("#renderCanvas").screenshot({ path: path.join(shotDir, name) });
}
const closePage = (page) => page.isClosed() ? null : page.close({ runBeforeUnload: true });

/* Opens two pages and starts both searching through the debug hook with OPTIONS (per page), waiting for both to play. */
async function startPair(env, options = [{}, {}]) {
    const pages = [await openPage(env, "first"), await openPage(env, "second")];
    await waitFor(async () => (await Promise.all(pages.map(lobby))).every((l) => l.available), 10000);
    for (const [i, page] of pages.entries()) {
        await page.evaluate((o) => window.rooftopRampage.net.startOnline(o), { inputSeed: 11 + i * 11, silenceTimeoutMs: SILENCE_MS, ...options[i] });
    }
    const playing = await waitFor(async () => (await Promise.all(pages.map(status))).every((s) => s.status === "playing" || s.status === "failed"), 45000);
    const statuses = await Promise.all(pages.map(status));
    console.log(`  status: ${statuses.map((s) => `${s.status}${s.role ? ` (${s.role})` : ""}${s.error ? `: ${s.error}` : ""}`).join(", ")}`);
    return { pages, playing: playing && statuses.every((s) => s.status === "playing"), statuses };
}

function compareHashes(hashes) {
    const common = Object.keys(hashes[0] || {}).filter((tick) => tick in (hashes[1] || {}));
    return { common: common.length, mismatched: common.filter((tick) => hashes[0][tick] !== hashes[1][tick]) };
}

const SCENARIOS = {
    async menu(env, check) {
        const first = await openPage(env, "first", { join: false });
        await waitFor(async () => (await lobby(first)).available, 10000);
        const before = await lobby(first);
        check(before.available && /^\d+ ONLINE/.test(before.text), `the main menu shows the player count (${JSON.stringify(before.text)})`);
        check(!before.onlineButtonEnabled, "Online is disabled before a local player joins");
        await first.keyboard.press("Enter");
        await wait(500);
        const joined = await lobby(first);
        check(joined.onlineButtonEnabled, "Online is enabled once one local player has joined");
        const f = await focus(first);
        check(f && f.button === "Button_OnePlayer", `One Player is focused (${f && f.button})`);
        const second = await openPage(env, "second", { join: false });
        const raised = await waitFor(async () => (await lobby(first)).online === before.online + 1, 5000);
        await shot(first, "menu-two-online.png");
        check(raised, `a second page raises the count by one (${before.online} → ${(await lobby(first)).online}; text ${JSON.stringify((await lobby(first)).text)})`);
        await closePage(second);
        const lowered = await waitFor(async () => (await lobby(first)).online === before.online, 5000);
        check(lowered, "closing the second page lowers it again");
        await closePage(first);
    },

    async "two-local"(env, check) {
        /* X wakes each pad: the menus do not take it as a select, so the focused One Player stays unchosen. */
        const pressAll = async (page, count) => {
            for (let i = 0; i < count; i++) await page.evaluate((i) => window.__pad.press(2, true, i), i);
            await wait(300);
            for (let i = 0; i < count; i++) await page.evaluate((i) => window.__pad.press(2, false, i), i);
            await wait(500);
        };
        let page = await openPage(env, "one pad", { gamepads: 1 });
        await waitFor(async () => (await lobby(page)).available, 10000);
        await pressAll(page, 1);
        let l = await lobby(page);
        check(l.available && l.localPlayers === 1, `a keyboard and one gamepad are one local player (${l.localPlayers}, ${JSON.stringify(l.text)})`);
        check(l.onlineButtonEnabled, "Online is enabled for that player");
        check(l.twoPlayerEnabled, "Two Players is enabled, splitting the two devices");
        await closePage(page);
        page = await openPage(env, "two pads", { gamepads: 2 });
        await waitFor(async () => (await lobby(page)).available, 10000);
        await pressAll(page, 2);
        l = await lobby(page);
        check(l.available && l.localPlayers === 2, `a second gamepad is a second local player (${l.localPlayers}, ${JSON.stringify(l.text)})`);
        check(!l.onlineButtonEnabled, "Online is disabled with two local players");
        await closePage(page);
    },

    async ui(env, check) {
        const pages = [await openPage(env, "first"), await openPage(env, "second")];
        await waitFor(async () => (await Promise.all(pages.map(lobby))).every((l) => l.available), 10000);
        await tap(pages[0], "w");
        await tap(pages[0], "Enter");
        await wait(1500);
        const f = await focus(pages[0]);
        check(f && f.screen === "online", `choosing Online shows the online screen (${JSON.stringify(f)})`);
        const searching = await waitFor(async () => (await lobby(pages[1])).searching >= 1, 4000);
        await shot(pages[0], "online-searching.png");
        check(searching, `the other page's count shows one searching (${JSON.stringify((await lobby(pages[1])).text)})`);
        await tap(pages[1], "w");
        await tap(pages[1], "Enter");
        const started = await waitFor(async () => (await Promise.all(pages.map(phase))).every((p) => p === "CharacterSelect"), 30000);
        const s = await Promise.all(pages.map(stats));
        check(started && s.every((x) => x && x.running && x.sessionState === 3), `both pages reached character select in a netplay session (${(await Promise.all(pages.map(phase)))})`);
        await closePage(pages[1]);
        await waitFor(async () => await lastEnd(pages[0]), 3000);
        const end = await lastEnd(pages[0]);
        const notice = await pages[0].evaluate(() => window.rooftopRampage.net.lobby() && window.rooftopRampage.getMenuFocus());
        check(end && end.reason === "left", `the other page ended with reason left (${JSON.stringify(end)})`);
        check(notice && notice.screen === "mainMenu" && (await phase(pages[0])) === "None", "and is back on the main menu");
        check(await pages[0].evaluate(() => window.rooftopRampage.net.notice()) === "OPPONENT LEFT", "showing OPPONENT LEFT");
        await closePage(pages[0]);
    },

    async cancel(env, check) {
        const page = await openPage(env, "page");
        await waitFor(async () => (await lobby(page)).available, 10000);
        const before = (await lobby(page)).searching;
        await tap(page, "w");
        await tap(page, "Enter");
        const up = await waitFor(async () => (await lobby(page)).searching === before + 1, 4000);
        check(up, "the search raises the searching count");
        await tap(page, "Escape");
        await wait(500);
        const f = await focus(page);
        check(f && f.screen === "mainMenu", `Escape returns to the main menu (${JSON.stringify(f)})`);
        const down = await waitFor(async () => (await lobby(page)).searching === before, 4000);
        check(down, "the server's searching count drops back");
        await closePage(page);
    },

    async play(env, check) {
        const { pages, playing, statuses } = await startPair(env);
        check(playing, "both pages were matched and connected over WebRTC");
        check(statuses.map((s) => s.role).sort().join() === "guest,host", `one host and one guest (${statuses.map((s) => s.role)})`);
        if (env.matchmaker) {
            const ended = await waitFor(() => env.matchmaker.matches.size === 0, 5000);
            check(ended, "the server ended the match once both peers reported connected");
        }
        await wait(seconds * 1000);
        const s = await Promise.all(pages.map(stats));
        s.forEach((x, i) => console.log(`  ${i ? "second" : "first "}: ${JSON.stringify({ ticks: x.ticks, rollbacks: x.rollbacks, maxRollback: x.maxRollback, stalledTicks: x.stalledTicks, desyncs: x.desyncs, rtt: x.rtt, rttSamples: x.rttSamples, frameAdvantage: Number(x.frameAdvantage.toFixed(2)), confirmedTick: x.confirmedTick, phase: x.phase })}`));
        check(s.every((x) => x.phase === "Battle"), `both peers reached a battle (${s.map((x) => x.phase)})`);
        const hashes = compareHashes(await Promise.all(pages.map((page) => net(page, () => window.rooftopRampage.net.confirmedHashes()))));
        check(hashes.common >= 300 && hashes.mismatched.length === 0, `confirmed hashes match on ${hashes.common - hashes.mismatched.length} of ${hashes.common} common ticks`);
        check(s.every((x) => x.desyncs === 0), "no desync reported");
        /* Round trips are whole milliseconds, so over loopback a measured one can read 0 ms; the sample count shows it was taken. */
        check(s.every((x) => x.rttSamples > 0), `round trip measured (${s.map((x) => x.rttSamples)} samples, ${s.map((x) => x.rtt)} ms)`);
        await Promise.all(pages.map(closePage));
    },

    async exit(env, check) {
        const common = { knockoutFromTick: 600, exitOnPostGame: true };
        const { pages, playing } = await startPair(env, [common, common]);
        check(playing, "both pages were matched and connected over WebRTC");
        await waitFor(async () => (await Promise.all(pages.map(lastEnd))).every((e) => e), 60000);
        const ends = await Promise.all(pages.map(lastEnd));
        console.log(`  ends: ${JSON.stringify(ends)}`);
        check(ends.every((e) => e && e.reason === "exit"), "both peers ended with reason exit");
        check(ends[0] && ends[1] && ends[0].endedSimTick !== null && ends[0].endedSimTick === ends[1].endedSimTick, `the session ended on the same simulation tick (${ends.map((e) => e && e.endedSimTick)})`);
        check((await Promise.all(pages.map(stats))).every((x) => x.phase === "None"), "both peers returned to the main menu");
        await Promise.all(pages.map(closePage));
    },

    async unreachable(env, check) {
        const page = await openPage(env, "page", { mmUrl: "ws://127.0.0.1:9/" });
        await wait(1000);
        const l = await lobby(page);
        check(!l.available && l.text === "OFFLINE", `the main menu shows OFFLINE (${JSON.stringify(l.text)})`);
        check(!l.onlineButtonEnabled, "Online is disabled");
        await closePage(page);
    }
};

(async () => {
    const failures = [];
    const files = await serve(buildDir);
    const pageUrl = `http://127.0.0.1:${files.address().port}/?renderer=webgl`;
    let local = null;
    if (!externalServer) {
        local = await require("../server/src/server.js").start({ port: 0, iceServers: [] });
    }
    const mmUrl = externalServer || `ws://127.0.0.1:${local.port}/`;
    console.log(`matchmaking server: ${mmUrl}${local ? " (in process)" : ""}`);
    const browser = await chromium.launch({ args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader",
        "--disable-features=WebRtcHideLocalIpsWithMdns"] });
    const env = { browser, pageUrl, mmUrl, failures, matchmaker: local && local.matchmaker };
    try {
        for (const name of Object.keys(SCENARIOS).filter((n) => !only.length || only.includes(n))) {
            console.log(name);
            await SCENARIOS[name](env, (ok, message) => { console.log(`  ${message}: ${ok ? "ok" : "FAILED"}`); if (!ok) failures.push(`${name}: ${message}`); });
        }
    } catch (e) {
        failures.push(e.stack || e.message);
    } finally {
        await browser.close();
        files.close();
        if (local) await local.close();
    }
    if (failures.length) {
        console.log("FAIL");
        failures.forEach((f) => console.log(`  ${f}`));
        process.exit(1);
    }
    console.log("PASS");
})();
