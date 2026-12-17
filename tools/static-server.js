/* Static file server for a production build, shared by tools/serve.js and tools/smoke-test.js. */
const http = require("http");
const fs = require("fs");
const path = require("path");

const MIME = { ".html": "text/html", ".js": "text/javascript", ".png": "image/png", ".glb": "model/gltf-binary",
    ".mp3": "audio/mpeg", ".wav": "audio/wav", ".fx": "text/plain", ".env": "application/octet-stream",
    ".ttf": "font/ttf", ".ico": "image/x-icon" };

/* Serves ROOT on HOST:PORT (port 0 picks a free one) and resolves to the listening http.Server. */
function serve(root, port = 0, host = "127.0.0.1") {
    const server = http.createServer((req, res) => {
        const file = path.join(root, decodeURIComponent(new URL(req.url, "http://x").pathname));
        const target = file.endsWith(path.sep) ? path.join(file, "index.html") : file;
        if (!target.startsWith(root) || !fs.existsSync(target) || fs.statSync(target).isDirectory()) {
            res.writeHead(404).end();
            return;
        }
        res.writeHead(200, { "Content-Type": MIME[path.extname(target)] || "application/octet-stream" });
        fs.createReadStream(target).pipe(res);
    });
    return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => resolve(server));
    });
}

module.exports = { serve };
