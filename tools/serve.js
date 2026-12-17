#!/usr/bin/env node
/*
 * Serves a production build for playing in a local browser.
 *
 * Usage: node tools/serve.js [BUILD_DIR=dist] [PORT=8080] [HOST=127.0.0.1]
 *   npm run build && npm run serve
 * Pass HOST=0.0.0.0 to reach the site from other devices on the network, such as a phone for touch controls.
 */
const fs = require("fs");
const path = require("path");
const { serve } = require("./static-server");

const buildDir = path.resolve(process.argv[2] || "dist");
const port = Number(process.argv[3] || 8080);
const host = process.argv[4] || "127.0.0.1";

if (!fs.existsSync(path.join(buildDir, "index.html"))) {
    console.error(`no index.html in ${buildDir}: run npm run build first`);
    process.exit(1);
}
serve(buildDir, port, host).then((server) => {
    console.log(`serving ${buildDir} at http://${host}:${server.address().port}/`);
}, (error) => {
    console.error(`cannot listen on ${host}:${port}: ${error.message}`);
    process.exit(1);
});
