// One command, and the page's wasm is ready.
//
//   node build.mjs
//
// Two artefacts land in build/: `sim.wasm`, compiled here from sim/ for
// wasm32-unknown-unknown, and `wtp.wasm`, downloaded from the translator's pinned
// release and checked against the digest in wasm-pins.json. The second one fails
// closed: a different byte is an error, not a warning, because the point of the
// pin is that the wire engine the demo runs is one known build.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const BUILD = path.join(ROOT, "build");
const pins = JSON.parse(fs.readFileSync(path.join(ROOT, "wasm-pins.json"), "utf8"));

fs.mkdirSync(BUILD, { recursive: true });

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

function buildSim() {
  const out = path.join(BUILD, "sim.wasm");
  try {
    execFileSync(
      "cargo",
      ["build", "--release", "--target", "wasm32-unknown-unknown", "--quiet"],
      { cwd: path.join(ROOT, "sim"), stdio: "inherit" },
    );
  } catch (error) {
    console.error(
      "the simulation did not compile. It needs Rust with the wasm32 target:\n" +
        "  rustup target add wasm32-unknown-unknown\n" +
        `  (${error.message})`,
    );
    process.exit(1);
  }
  const wasm = path.join(ROOT, "sim", "target", "wasm32-unknown-unknown", "release", "sim.wasm");
  fs.copyFileSync(wasm, out);
  const bytes = fs.statSync(out).size;
  console.log(`sim.wasm      ${(bytes / 1024).toFixed(1)} KiB  sha256 ${digest(fs.readFileSync(out)).slice(0, 16)}…`);
}

async function buildHost() {
  const out = path.join(BUILD, "wtp.wasm");
  const pin = pins.translator;
  if (fs.existsSync(out) && digest(fs.readFileSync(out)) === pin.sha256) {
    console.log(`wtp.wasm      ${pin.tag} (cached, digest matches)`);
    return;
  }
  const response = await fetch(pin.asset);
  if (!response.ok) {
    console.error(`translator ${pin.tag}: ${response.status} from ${pin.asset}`);
    process.exit(1);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  const got = digest(bytes);
  if (got !== pin.sha256) {
    console.error(`wtp.wasm is not the pinned byte: ${got} != ${pin.sha256}`);
    process.exit(1);
  }
  fs.writeFileSync(out, bytes);
  console.log(`wtp.wasm      ${pin.tag}  ${(bytes.length / 1024).toFixed(1)} KiB  digest matches`);
}

buildSim();
await buildHost();
