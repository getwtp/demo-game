// Where the relay is.
//
// The demo does not vendor a relay and does not build one: `posthouse` is a Rust
// binary from its own repository, and this only finds it. `POSTHOUSE_BIN` names
// the binary, `POSTHOUSE_DIR` names a checkout, and the fallback is the sibling
// checkout `../posthouse` — the same convention getwtp/wayfarer uses, so a
// person who already has the family checked out next to each other needs no
// configuration at all.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EXE = process.platform === "win32" ? ".exe" : "";

/** `~/x` is a path a person types; `path.resolve` does not expand it. */
const expand = (value) =>
  path.resolve(value.startsWith("~") ? path.join(os.homedir(), value.slice(1)) : value);

export function posthouseRoot() {
  const candidates = process.env.POSTHOUSE_DIR
    ? [expand(process.env.POSTHOUSE_DIR)]
    : [path.join(ROOT, "..", "posthouse"), path.join(ROOT, "posthouse")];
  return candidates.find((dir) => fs.existsSync(path.join(dir, "Cargo.toml"))) ?? null;
}

export function posthouseBinary() {
  const dirs = [];
  if (process.env.POSTHOUSE_BIN) dirs.push(path.dirname(expand(process.env.POSTHOUSE_BIN)));
  const root = posthouseRoot();
  if (root) dirs.push(path.join(root, "target", "release"), path.join(root, "target", "debug"));
  for (const dir of dirs) {
    const candidate = path.join(dir, `posthouse${EXE}`);
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(
    "no posthouse relay: set POSTHOUSE_DIR to a getwtp/posthouse checkout (cargo build --release in it) " +
      "or POSTHOUSE_BIN to the binary",
  );
}
