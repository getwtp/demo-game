// Starting the two servers, in the one order that works.
//
// The game server names its port, the relay is told that port and nothing else,
// and both print a line when they are ready — which is the only readiness signal
// either of them gives, so it is also the one this code waits for. The dev script
// and the gate share this file instead of each growing its own copy.

import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { posthouseBinary } from "./posthouse.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Resolves when a child prints a line matching `pattern`, with the match. */
export function waitForLine(child, pattern, ms = 20_000, label = "the server") {
  return new Promise((resolve, reject) => {
    let buffered = "";
    const timer = setTimeout(() => reject(new Error(`${label} did not start in ${ms} ms: ${buffered}`)), ms);
    const onData = (chunk) => {
      buffered += chunk.toString();
      const hit = buffered.match(pattern);
      if (hit) {
        clearTimeout(timer);
        child.stdout.off("data", onData);
        resolve({ match: hit, output: buffered });
      }
    };
    child.stdout.on("data", onData);
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`${label} exited ${code}: ${buffered}`));
    });
  });
}

/** A plain TCP listener; returns its port and the lines it printed. */
export async function startGameServer({ port = 0, maxMoves = 1000 } = {}) {
  const lines = [];
  const child = spawn(
    process.execPath,
    [path.join(ROOT, "server", "game-server.mjs"), `--host=127.0.0.1`, `--port=${port}`, `--max-moves=${maxMoves}`],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  child.stdout.on("data", (chunk) => {
    for (const line of chunk.toString().split(/\r?\n/)) if (line) lines.push(line);
  });
  child.stderr.on("data", (chunk) => lines.push(`[stderr] ${chunk.toString().trim()}`));
  const { match } = await waitForLine(child, /game listening on ([\d.]+):(\d+)/, 20_000, "the game server");
  return { child, port: Number(match[2]), lines };
}

/** The WTP relay, with the game port — and only the game port — in its policy. */
export async function startRelay(gamePort, { extra = [] } = {}) {
  const binary = posthouseBinary();
  const child = spawn(
    binary,
    ["--host=127.0.0.1", "--port=0", "--allow-private", `--ports=${gamePort}`, ...extra],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  const lines = [];
  child.stderr.on("data", (chunk) => lines.push(`[stderr] ${chunk.toString().trim()}`));
  child.stdout.on("data", (chunk) => {
    for (const line of chunk.toString().split(/\r?\n/)) if (line) lines.push(line);
  });
  const { match } = await waitForLine(child, /posthouse listening on ([\d.]+):(\d+)/, 20_000, "the relay");
  return { child, binary, wsPort: Number(match[2]), lines };
}

export function stop(child) {
  if (!child || child.killed) return;
  try {
    child.kill();
  } catch {}
}
