// `npm start`, for a person rather than a gate.
//
// Builds what is missing, starts the game server, hands its port to the relay,
// serves the page, and prints one URL. Open it twice: the first tab takes seat A
// and the second takes seat B, and the game begins when both are there.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startGameServer, startRelay, stop } from "./processes.mjs";
import { startServer, ROOT } from "./serve.mjs";

if (!fs.existsSync(path.join(ROOT, "build", "sim.wasm")) || !fs.existsSync(path.join(ROOT, "build", "wtp.wasm"))) {
  execFileSync(process.execPath, [path.join(ROOT, "build.mjs")], { stdio: "inherit" });
}

const game = await startGameServer();
const relay = await startRelay(game.port);
const app = await startServer(0);

const url =
  `http://127.0.0.1:${app.port}/?relay=ws://127.0.0.1:${relay.wsPort}` +
  `&game=127.0.0.1:${game.port}&room=m1`;

console.log(`
  the game server  127.0.0.1:${game.port}   (a plain TCP listener)
  the relay        ws://127.0.0.1:${relay.wsPort}
  the page         ${url}

  open that URL in two tabs. Seat A and seat B are whoever arrives first and
  second; arrow keys or WASD move. Ctrl-C stops all three.
`);

const shutdown = () => {
  stop(game.child);
  stop(relay.child);
  app.server.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
// Nodes that outlive the parent are the classic way a relay is left behind.
process.on("exit", () => {
  stop(game.child);
  stop(relay.child);
});
