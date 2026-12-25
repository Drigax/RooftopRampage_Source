#!/usr/bin/env node
/*
 * Checks that a production build leaves out the debug and test hooks: none of the hook names below may appear in
 * BUILD_DIR/js/rooftopRampage.js. They are property names on window.rooftopRampage, which minification keeps, so a
 * hook compiled in shows up here by name. `npm run build` runs this after webpack.
 *
 * Usage: node tools/check-production.js [BUILD_DIR=dist]
 *
 * Exits 1 when a hook name is found or the bundle is missing.
 */
const fs = require("fs");
const path = require("path");

const buildDir = path.resolve(process.argv[2] || "dist");
const bundle = path.join(buildDir, "js", "rooftopRampage.js");
/* Names used only by the hooks that DEBUG_HOOKS gates in src/game.ts, matched as whole words. Hooks named after a
   Game method that stays in the bundle (replay, playRecording, stopPlayback) are covered by their neighbours. */
const HOOK_NAMES = ["getMatchState", "getSession", "getMenu", "getMenuFocus", "getGuiControlCenter", "setSimPaused", "stepSim", "saveSim", "loadSim", "hashSim",
    "getSimTick", "getPhase", "getPlayerViews", "setRecordSessions", "getRecording", "placePlayer", "getTouchInput", "startBridge", "onlineStatus"];

if (!fs.existsSync(bundle)) {
    console.error(`no bundle at ${bundle}: run npm run build first`);
    process.exit(1);
}
const source = fs.readFileSync(bundle, "utf8");
const found = HOOK_NAMES.filter((name) => new RegExp(`\\b${name}\\b`).test(source));
console.log(`${path.relative(process.cwd(), bundle)}: ${(source.length / 1024).toFixed(0)} KiB, checked ${HOOK_NAMES.length} hook names`);
if (found.length) {
    console.log(`FAIL: debug hooks in the production bundle: ${found.join(", ")}`);
    process.exit(1);
}
console.log("PASS: no debug hooks in the production bundle");
