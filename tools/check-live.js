#!/usr/bin/env node
/*
 * Live site check after a release: opens URL in headless Chromium, waits for the title screen, presses Enter for the
 * main menu, and saves SHOT_DIR/live-title.png and SHOT_DIR/live-menu.png. Checks that the page raised no errors, that
 * the canvas is drawn, that the menu press changed the picture, and that the page shows the TUBE TV and SOUND switches.
 *
 * Usage: node tools/check-live.js [URL=https://drigax.github.io/RooftopRampage/] [SHOT_DIR=smoke-shots]
 *
 * Exits 1 on a failed check. Needs Playwright's Chromium: `npx playwright-core install chromium`.
 */
const fs = require("fs");
const path = require("path");
const { chromium } = require("playwright-core");

const url = process.argv[2] || "https://drigax.github.io/RooftopRampage/";
const shotDir = path.resolve(process.argv[3] || "smoke-shots");

(async () => {
    fs.mkdirSync(shotDir, { recursive: true });
    const browser = await chromium.launch({ args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"] });
    const failures = [];
    const check = (ok, message) => { console.log(`${message}: ${ok ? "ok" : "FAILED"}`); if (!ok) failures.push(message); };
    try {
        const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
        const errors = [];
        page.on("pageerror", (e) => errors.push(e.message));
        await page.goto(url, { waitUntil: "load" });
        await page.waitForTimeout(10000);
        const canvas = page.locator("#renderCanvas");
        check(await canvas.count() > 0, "game canvas present");
        const title = await canvas.screenshot();
        fs.writeFileSync(path.join(shotDir, "live-title.png"), title);
        const text = await page.evaluate(() => document.body.innerText.toUpperCase());
        check(text.includes("TUBE TV") && text.includes("SOUND"), "TUBE TV and SOUND switches shown");
        await page.keyboard.press("Enter");
        await page.waitForTimeout(3000);
        const menu = await canvas.screenshot();
        fs.writeFileSync(path.join(shotDir, "live-menu.png"), menu);
        check(!title.equals(menu), "Enter on the title screen changes the picture");
        check(errors.length === 0, `no page errors${errors.length ? " (" + errors.join("; ") + ")" : ""}`);
    } catch (e) {
        failures.push(e.message);
    } finally {
        await browser.close();
    }
    console.log(`screenshots: ${path.join(shotDir, "live-title.png")}, ${path.join(shotDir, "live-menu.png")}`);
    if (failures.length) {
        console.log("FAIL");
        failures.forEach((f) => console.log(`  ${f}`));
        process.exit(1);
    }
    console.log("PASS");
})();
