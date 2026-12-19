"use strict";
/* A small test client on Node's built-in WebSocket (Node 22+), shared by the tests and check-server.js.
   connect(url) resolves once open to {ws, send(message), next(type, timeoutMs), close(), closed}; next() resolves with
   the first unread message of TYPE. OPTIONS goes to the WebSocket constructor; Node's accepts {headers}. */
function connect(url, options = {}) {
    return new Promise((resolve, reject) => {
        const ws = options.headers ? new WebSocket(url, options) : new WebSocket(url);
        const inbox = [], waiters = [];
        let resolveClosed;
        const closed = new Promise((r) => { resolveClosed = r; });
        const deliver = () => {
            for (let w = 0; w < waiters.length; w++) {
                const index = inbox.findIndex((m) => m.type === waiters[w].type);
                if (index >= 0) {
                    const [message] = inbox.splice(index, 1);
                    const [waiter] = waiters.splice(w--, 1);
                    clearTimeout(waiter.timer);
                    waiter.resolve(message);
                }
            }
        };
        ws.addEventListener("message", (e) => { inbox.push(JSON.parse(e.data)); deliver(); });
        ws.addEventListener("close", (e) => resolveClosed(e.code));
        ws.addEventListener("error", () => reject(new Error(`could not connect to ${url}`)));
        ws.addEventListener("open", () => resolve({
            ws, closed,
            send: (message) => ws.send(JSON.stringify(message)),
            next: (type, timeoutMs = 5000) => new Promise((res, rej) => {
                const waiter = { type, resolve: res, timer: setTimeout(() => {
                    waiters.splice(waiters.indexOf(waiter), 1);
                    rej(new Error(`no ${type} message within ${timeoutMs} ms (unread: ${JSON.stringify(inbox)})`));
                }, timeoutMs) };
                waiters.push(waiter);
                deliver();
            }),
            close: () => ws.close()
        }));
    });
}

module.exports = { connect };
