// The static half of the demo, and nothing else.
//
// It serves six files the page needs and refuses everything else: the app, the
// two wasm modules, the vendored WTP host, and the shared protocol module the
// server also imports. It is a file server for the page's own assets, not an
// API — no game byte ever crosses it.

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(HERE, "..");

const JS = "text/javascript; charset=utf-8";

export const FILES = {
  "/": ["client/index.html", "text/html; charset=utf-8"],
  "/index.html": ["client/index.html", "text/html; charset=utf-8"],
  "/app.js": ["client/app.js", JS],
  "/game.js": ["client/game.js", JS],
  "/wtp.js": ["client/wtp.js", JS],
  "/transport.js": ["client/transport.js", JS],
  "/wt.js": ["client/wt.js", JS],
  "/frames.js": ["client/frames.js", JS],
  "/protocol.mjs": ["shared/protocol.mjs", JS],
  "/style.css": ["client/style.css", "text/css; charset=utf-8"],
  "/sim.wasm": ["build/sim.wasm", "application/wasm"],
  "/wtp.wasm": ["build/wtp.wasm", "application/wasm"],
};

export function startServer(port = 0, host = "127.0.0.1") {
  const server = http.createServer((req, res) => {
    const { pathname } = new URL(req.url, "http://127.0.0.1");
    const entry = FILES[pathname];
    if (!entry) {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found\n");
      return;
    }
    fs.readFile(path.join(ROOT, entry[0]), (error, bytes) => {
      if (error) {
        res.writeHead(500, { "content-type": "text/plain" });
        res.end(`${entry[0]} is missing — run npm run build\n`);
        return;
      }
      res.writeHead(200, {
        "content-type": entry[1],
        // Revalidate rather than re-download: a reload must be a reload, not a
        // cold fetch of two wasm modules.
        "cache-control": "no-cache",
      });
      res.end(bytes);
    });
  });
  return new Promise((resolve) => {
    server.listen(port, host, () => resolve({ server, port: server.address().port }));
  });
}
