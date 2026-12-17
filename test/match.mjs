// Milestone 1.4's gate.
//
//   npm run build          # once: sim.wasm + the pinned wtp.wasm
//   POSTHOUSE_DIR=../posthouse npm test
//
// It drives two real browser tabs through the real path — the page, the WTP
// host in wasm, the relay, the game server's plain TCP listener — plays 100
// moves, and holds the milestone's sentence to the letter:
//
//   1. two tabs in one match play 100 moves;
//   2. both clients' final state hashes are equal;
//   3. every move was accepted exactly once, counted on both clients and on the
//      server;
//   4. the median input-to-visible latency is printed with the host and range;
//   5. a tab that reloads mid-match rejoins with the match state intact inside
//      2 s;
//   6. the page's own rendering says the same thing — the move count and the
//      score drawn in the DOM are compared against the simulation and the
//      server, so a page that quietly stops updating fails the gate even though
//      every API returned the truth.
//
// It exits non-zero on any of them.

import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import { launchBrowser, openPage, poll, sleep } from "./cdp.mjs";
import { startGameServer, startRelay, stop } from "../scripts/processes.mjs";
import { startServer, ROOT } from "../scripts/serve.mjs";

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};

const MOVES = Number(flag("moves", 100));
const RELOAD_AT = Number(flag("reload-at", Math.floor(MOVES / 2)));
const REJOIN_LIMIT_MS = 2000;
const KEYCODE = [38, 39, 40, 37]; // up, right, down, left
const KEYNAME = ["ArrowUp", "ArrowRight", "ArrowDown", "ArrowLeft"];

let failed = 0;
let checks = 0;
function check(name, ok, detail) {
  checks++;
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

if (!fs.existsSync(path.join(ROOT, "build", "sim.wasm")) || !fs.existsSync(path.join(ROOT, "build", "wtp.wasm"))) {
  console.error("build the wasm first: npm run build");
  process.exit(2);
}

const room = `gate-${Date.now().toString(36)}`;
const host = os.hostname();
const record = { host, room, moves: MOVES, reloadAt: RELOAD_AT, startedAt: new Date().toISOString() };

const game = await startGameServer({ maxMoves: MOVES + 10 });
const relay = await startRelay(game.port);
const app = await startServer(0);
const base = `http://127.0.0.1:${app.port}/`;
const url = (player) =>
  `${base}?relay=ws://127.0.0.1:${relay.wsPort}&game=127.0.0.1:${game.port}&room=${room}&player=${player}`;

console.log(`host ${host}`);
console.log(`game server 127.0.0.1:${game.port} · relay ws://127.0.0.1:${relay.wsPort} · page ${base}`);
record.dial = `127.0.0.1:${game.port}`;

let browser = null;
const pages = {};
try {
  browser = await launchBrowser();
  pages.A = await openPage(browser, url("A"));
  pages.B = await openPage(browser, url("B"));

  const live = "window.gameDemo && window.gameDemo.phase() === 'live'";
  await poll(pages.A, live, (v) => v === true, 30_000);
  await poll(pages.B, live, (v) => v === true, 30_000);
  check("both tabs reached a live match", true, `${room}`);

  // The page names the listener, and the relay is the thing that dialled it.
  const shown = await pages.A.evaluate(`({
    dial: document.getElementById("dial").textContent,
    relay: document.getElementById("relay").textContent,
    seat: document.getElementById("seat").textContent,
  })`);
  check(
    "the page names the plain TCP listener it dialled",
    shown.dial === `127.0.0.1:${game.port}` && shown.relay === `ws://127.0.0.1:${relay.wsPort}`,
    `${shown.dial} through ${shown.relay}, seat ${shown.seat}`,
  );
  check(
    "the relay's own policy admits exactly the game's port",
    relay.lines.some((line) => line.startsWith("posthouse policy") && line.includes(String(game.port))),
    relay.lines.find((line) => line.startsWith("posthouse policy")) ?? "no policy line",
  );

  const seats = await Promise.all(["A", "B"].map((k) => pages[k].evaluate("window.gameDemo.status().seat")));
  check("the two tabs took the two seats", seats[0] !== seats[1], `seats ${seats.join(" and ")}`);

  const dispatch = async (page, dir) => {
    const params = {
      type: "keyDown",
      key: KEYNAME[dir],
      code: KEYNAME[dir],
      windowsVirtualKeyCode: KEYCODE[dir],
      nativeVirtualKeyCode: KEYCODE[dir],
    };
    await page.send("Input.dispatchKeyEvent", params);
    await page.send("Input.dispatchKeyEvent", { ...params, type: "keyUp" });
  };

  const applied = async (page) => {
    try {
      return await page.evaluate("window.gameDemo ? window.gameDemo.status().moves : -1");
    } catch {
      return -1;
    }
  };

  const waitForMove = async (count, ms = 10_000) => {
    const deadline = Date.now() + ms;
    for (;;) {
      const values = await Promise.all([applied(pages.A), applied(pages.B)]);
      if (values[0] === count && values[1] === count) return values;
      if (Date.now() > deadline) {
        throw new Error(`move ${count} not applied on both tabs: ${JSON.stringify(values)}`);
      }
      await sleep(5);
    }
  };

  // The DOM against the simulation, at intervals and at the end: the count a
  // person can see, not the number an API hands back.
  const domState = (page) =>
    page.evaluate(`({
      moves: Number(document.getElementById("moves").textContent),
      hash: document.getElementById("hash").textContent,
      scoreA: Number(document.getElementById("score-a").textContent),
      scoreB: Number(document.getElementById("score-b").textContent),
      latency: document.getElementById("latency").textContent,
      status: document.getElementById("status").dataset.phase,
    })`);

  const assertDomMatchesSim = async (count) => {
    const [dom, sim] = await Promise.all([
      domState(pages.A),
      pages.A.evaluate("window.gameDemo.status()"),
    ]);
    check(
      "the page draws the moves the simulation holds",
      dom.moves === count && dom.moves === sim.moves,
      `DOM ${dom.moves}, simulation ${sim.moves}, expected ${count}`,
    );
    check(
      "the page draws the hash the simulation computed",
      dom.hash === sim.hash,
      `DOM ${dom.hash}, simulation ${sim.hash}`,
    );
    check(
      "the page draws the score the simulation computed",
      dom.scoreA === sim.scores[0] && dom.scoreB === sim.scores[1],
      `DOM ${dom.scoreA}–${dom.scoreB}, simulation ${sim.scores[0]}–${sim.scores[1]}`,
    );
  };

  // A serpentine sweep across the board: 13 moves along a row, one down, then
  // back the other way. Deterministic, so a failing run is reproducible, and it
  // crosses cells instead of pacing a corner, so coins are actually collected.
  const sweep = (n) => {
    const inRow = (n - 1) % 14;
    const row = Math.floor((n - 1) / 14);
    if (inRow === 13) return 2;
    return row % 2 === 0 ? 1 : 3;
  };
  const played = { A: 0, B: 0 };

  let rejoin = null;
  let sentBeforeReload = { A: 0, B: 0 };

  for (let move = 1; move <= MOVES; move++) {
    const tab = move % 2 === 1 ? "A" : "B";
    // Only one tab of a window is visible, and Chrome throttles a hidden
    // tab's task queue (~50 ms) — so the tab being typed into is the one that
    // is in front, exactly as a player's would be.
    await pages[tab].send("Page.bringToFront");
    const step = sweep((played[tab] += 1));
    // Seat B walks the same pattern mirrored, so both seats cross cells rather
    // than one of them pacing its half of the board.
    const dir = tab === "B" && step !== 2 ? 4 - step : step;
    await dispatch(pages[tab], dir);
    await waitForMove(move);

    if (move === RELOAD_AT) {
      const [a, b] = await Promise.all([
        pages.A.evaluate("window.gameDemo.status()"),
        pages.B.evaluate("window.gameDemo.status()"),
      ]);
      sentBeforeReload = { A: a.sent, B: b.sent };
      const before = await pages.A.evaluate("({ hash: window.gameDemo.status().hash, moves: window.gameDemo.status().moves })");
      await pages.B.evaluate("window.__beforeReload = 1");
      const started = Date.now();
      await pages.B.send("Page.reload", { ignoreCache: false });
      // Back to a live match whose state is the state A is showing, or the
      // rejoin has not happened yet.
      const rejoined = await poll(
        pages.B,
        `(() => { const s = window.gameDemo && window.gameDemo.status();
                  if (!s || window.__beforeReload || s.phase !== "live") return null;
                  return { hash: s.hash, moves: s.moves }; })()`,
        (value) => value !== null && value.hash === before.hash && value.moves === before.moves,
        REJOIN_LIMIT_MS,
      ).catch((error) => ({ error: error.message }));
      const ms = Date.now() - started;
      rejoin = { ms, hash: rejoined.hash ?? null, error: rejoined.error };
      check(
        `a tab that reloads mid-match rejoins with the state intact inside ${REJOIN_LIMIT_MS / 1000} s`,
        !rejoined.error && rejoined.hash === before.hash && ms <= REJOIN_LIMIT_MS,
        `${ms} ms, hash ${rejoined.hash ?? "none"} at move ${rejoined.moves ?? "?"} against ${before.hash} on the other tab`,
      );
      const domAfter = await domState(pages.B);
      check(
        "the reloaded tab draws the replayed match",
        domAfter.moves === before.moves && domAfter.hash === before.hash,
        `DOM ${domAfter.moves} moves, ${domAfter.hash}`,
      );
    }

    if (move % 20 === 0 && move !== RELOAD_AT) await assertDomMatchesSim(move);
  }

  await waitForMove(MOVES);

  // 2. The hashes, from the simulation and from the page.
  const [statusA, statusB] = await Promise.all([
    pages.A.evaluate("window.gameDemo.status()"),
    pages.B.evaluate("window.gameDemo.status()"),
  ]);
  const [domA, domB] = await Promise.all([domState(pages.A), domState(pages.B)]);
  check(
    "both clients' final state hashes are equal",
    statusA.hash === statusB.hash && domA.hash === domB.hash && domA.hash === statusA.hash,
    `${statusA.hash} (simulation, both tabs; drawn on both)`,
  );
  check(
    "the match ended at the move count the gate asked for",
    statusA.moves === MOVES && statusB.moves === MOVES && domA.moves === MOVES && domB.moves === MOVES,
    `${MOVES} moves in the simulation and in the DOM of both tabs`,
  );

  // 3. Exactly once, from the clients' side.
  const once = (seqs) => seqs.length === MOVES && seqs.every((seq, i) => seq === i + 1);
  check(
    "every move was applied exactly once on each client",
    once(statusA.seqs) && once(statusB.seqs),
    `${statusA.seqs.length} and ${statusB.seqs.length} sequence numbers, contiguous 1..${MOVES}`,
  );

  // 3. Exactly once, from the server's side.
  const serverMoves = game.lines.filter((line) => line.startsWith("move "));
  const serverSeqs = serverMoves.map((line) => Number((line.match(/seq=(\d+)/) ?? [])[1]));
  const rejects = game.lines.filter((line) => line.startsWith("reject")).length;
  check(
    "every move was accepted exactly once by the game server",
    once(serverSeqs) && rejects === 0,
    `${serverSeqs.length} accepted move lines, sequence ${serverSeqs[0]}..${serverSeqs.at(-1)}, ${rejects} rejected`,
  );

  // 3. And no input was lost or doubled in the outage.
  const sentTotal = statusA.sent + sentBeforeReload.B + statusB.sent;
  check(
    "every input the gate typed crossed exactly once",
    sentTotal === MOVES,
    `${statusA.sent} typed in tab A, ${sentBeforeReload.B} + ${statusB.sent} in tab B around the reload`,
  );

  // 6. The rendering assertion, at the end of the match.
  await assertDomMatchesSim(MOVES);

  // 4. Latency: input-to-visible, measured in the page that did not type.
  // Taken from the tab that did the typing: it is the visible one, so its
  // number is the real input-to-visible path, not a throttled background
  // tab's. `by` is the seat that moved, so a page's own moves are the samples
  // where `by` is that page's seat.
  const own = (status) => status.detail.filter((d) => d.by === status.seat).map((d) => d.end);
  const samples = [...own(statusA), ...own(statusB)].filter((ms) => Number.isFinite(ms) && ms >= 0);
  const sorted = [...samples].sort((a, b) => a - b);
  const median = sorted.length ? (sorted.length % 2 ? sorted[sorted.length >> 1] : (sorted[(sorted.length >> 1) - 1] + sorted[sorted.length >> 1]) / 2) : NaN;
  const detail = [...statusA.detail, ...statusB.detail];
  const medOf = (key) => {
    const v = detail.map((d) => d[key]).filter(Number.isFinite).sort((a, b) => a - b);
    return v.length ? Number(v[v.length >> 1].toFixed(2)) : null;
  };
  record.breakdown = { transportMedianMs: medOf("received"), paintMedianMs: medOf("paint"), n: detail.length };
  record.latency = {
    medianMs: Number(median.toFixed(2)),
    minMs: Number(sorted[0]?.toFixed(2)),
    maxMs: Number(sorted.at(-1)?.toFixed(2)),
    samples: samples.length,
    host,
    definition:
      "input keydown to the frame in which the state including that move was drawn, " +
      "measured in the tab that typed (which is the visible one); the other tab draws the same move concurrently",
  };
  check(
    "the median input-to-visible latency was measured and printed",
    // The reloaded tab loses the samples it took before it reloaded; every
    // other move is measured, from the side that typed it.
    Number.isFinite(median) && samples.length >= MOVES / 2,
    `median ${median.toFixed(1)} ms on ${host} over ${samples.length} moves (${sorted[0].toFixed(1)}–${sorted.at(-1).toFixed(1)} ms)`,
  );
  console.log(
    `\n  input-to-visible: median ${median.toFixed(1)} ms · range ${sorted[0].toFixed(1)}–${sorted.at(-1).toFixed(1)} ms ` +
      `· ${samples.length} trials · host ${host} · loopback only, both tabs on one machine`,
  );

  // Nothing went wrong under the demo's own feet.
  check(
    "no page recorded a protocol error",
    statusA.errors.length === 0 && statusB.errors.length === 0,
    statusA.errors.concat(statusB.errors).join(" | ") || "none",
  );
  check("both tabs report a live page", domA.status === "live" && domB.status === "live", `${domA.status}, ${domB.status}`);

  record.result = {
    hashA: statusA.hash,
    hashB: statusB.hash,
    domHash: domA.hash,
    serverMoves,
    rejoin,
    scores: statusA.scores,
    frames: [statusA.frames, statusB.frames],
  };
} catch (error) {
  failed++;
  checks++;
  console.log(`FAIL  the gate itself: ${error.message}`);
  console.log(
    `      game server output:\n${game.lines.slice(-12).map((l) => `        ${l}`).join("\n")}\n` +
      `      relay output:\n${relay.lines.slice(-6).map((l) => `        ${l}`).join("\n")}`,
  );
} finally {
  await browser?.close();
  app.server.close();
  stop(game.child);
  stop(relay.child);
}

record.checks = { total: checks, failed };
record.finishedAt = new Date().toISOString();
const out = path.join(ROOT, "test", ".out");
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, "match.json"), `${JSON.stringify(record, null, 2)}\n`);

console.log(`\n${checks - failed}/${checks} checks passed; the run is recorded in test/.out/match.json`);
process.exit(failed === 0 ? 0 : 1);
