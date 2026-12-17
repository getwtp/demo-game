// Screenshots for the README, taken from a real match.
//
//   POSTHOUSE_DIR=../posthouse node scripts/shot.mjs
//
// It starts the same three processes the gate does, opens the two tabs, plays a
// handful of moves so the board is not empty, and writes the PNGs into
// docs/screenshots/. Nothing here is a mock-up: it is the page, rendered by the
// browser the demo runs in.

import fs from "node:fs";
import path from "node:path";
import { launchBrowser, openPage, poll, sleep } from "../test/cdp.mjs";
import { startGameServer, startRelay, stop } from "./processes.mjs";
import { startServer, ROOT } from "./serve.mjs";

const KEYCODE = [38, 39, 40, 37];
const KEYNAME = ["ArrowUp", "ArrowRight", "ArrowDown", "ArrowLeft"];
const OUT = path.join(ROOT, "docs", "screenshots");
fs.mkdirSync(OUT, { recursive: true });

const game = await startGameServer();
const relay = await startRelay(game.port);
const app = await startServer(0);
const url = (player) =>
  `http://127.0.0.1:${app.port}/?relay=ws://127.0.0.1:${relay.wsPort}` +
  `&game=127.0.0.1:${game.port}&room=shot&player=${player}`;

const browser = await launchBrowser();
const pages = [await openPage(browser, url("A")), await openPage(browser, url("B"))];
try {
  for (const page of pages) {
    await page.send("Emulation.setDeviceMetricsOverride", {
      width: 1360,
      height: 860,
      deviceScaleFactor: 1,
      mobile: false,
    });
  }
  await poll(pages[0], "window.gameDemo && window.gameDemo.phase() === 'live'", (v) => v === true, 20_000);
  await poll(pages[1], "window.gameDemo && window.gameDemo.phase() === 'live'", (v) => v === true, 20_000);

  const press = async (page, dir) => {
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

  for (let move = 1; move <= 24; move++) {
    await pages[move % 2].send("Page.bringToFront");
    await press(pages[move % 2], (move * 3) % 4);
    await poll(pages[0], "window.gameDemo.status().moves", (v) => v === move, 5_000);
  }

  const shots = { "01-match.png": pages[0], "02-other-tab.png": pages[1] };
  for (const [name, page] of Object.entries(shots)) {
    await page.send("Page.bringToFront");
    await sleep(150);
    const { data } = await page.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
    fs.writeFileSync(path.join(OUT, name), Buffer.from(data, "base64"));
    console.log(`wrote docs/screenshots/${name}`);
  }
  const status = await pages[0].evaluate("window.gameDemo.status()");
  console.log(`board: ${status.moves} moves, hash ${status.hash}, scores ${status.scores.join("–")}`);
} finally {
  await browser.close();
  app.server.close();
  stop(game.child);
  stop(relay.child);
}
