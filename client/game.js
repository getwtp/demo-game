// The simulation wrapper and the renderer.
//
// The state lives in the wasm module and nowhere else: `serial()` reads the
// canonical bytes the module wrote and decodes them for the canvas, and the hash
// is the module's own hash of those same bytes. Nothing here recomputes a
// position or a score in JavaScript, so a bug in the drawing cannot quietly
// become a bug in the thing the gate compares.

const SERIAL_LEN = 40;

export class Sim {
  static async load(url = "/sim.wasm") {
    const bytes = await (await fetch(url)).arrayBuffer();
    const { instance } = await WebAssembly.instantiate(bytes, {});
    return new Sim(instance.exports);
  }

  constructor(core) {
    this.core = core;
    this.width = core.game_width();
    this.height = core.game_height();
    this.replay = 0;
  }

  /** A fresh match from the server's seed. */
  reset(seed) {
    this.core.game_new(seed >>> 0);
    this.replay = 0;
  }

  apply(player, dir) {
    return this.core.game_apply(player, dir) === 1;
  }

  moves() {
    return this.core.game_moves();
  }

  score(player) {
    return this.core.game_score(player);
  }

  /** The state hash as 16 lowercase hex digits, unsigned. */
  hash() {
    return BigInt.asUintN(64, this.core.game_hash()).toString(16).padStart(16, "0");
  }

  /** The canonical state, decoded from the module's own bytes. */
  serial() {
    const at = this.core.game_serial();
    const len = this.core.game_serial_len();
    const bytes = new Uint8Array(this.core.memory.buffer, at, len);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const coins = [];
    for (let i = 0; i < 8; i++) {
      const o = 8 + i * 3;
      if (bytes[o + 2] === 1) coins.push({ x: bytes[o], y: bytes[o + 1] });
    }
    return {
      players: [
        { x: bytes[0], y: bytes[1], score: view.getUint16(4, true) },
        { x: bytes[2], y: bytes[3], score: view.getUint16(6, true) },
      ],
      coins,
      moves: view.getUint32(36, true),
      length: len === SERIAL_LEN,
    };
  }
}

const COLOURS = {
  A: "#4ad6d0",
  B: "#f2b450",
  coin: "#f7d774",
  grid: "rgba(255,255,255,0.09)",
  floor: "#0f1720",
};

export class Renderer {
  constructor(canvas, width, height, onResize) {
    this.canvas = canvas;
    this.onResize = onResize;
    this.width = width;
    this.height = height;
    canvas.style.aspectRatio = `${width} / ${height}`;
    this.ctx = canvas.getContext("2d");
    this.pulse = [null, null];
    this.resize();
    // Setting the backing store clears the canvas, so whoever owns the state
    // draws again: a resize must never leave an empty board behind.
    globalThis.addEventListener("resize", () => {
      this.resize();
      this.onResize?.();
    });
  }

  resize() {
    const ratio = Math.min(globalThis.devicePixelRatio || 1, 2);
    const rect = this.canvas.getBoundingClientRect();
    this.canvas.width = Math.max(1, Math.round(rect.width * ratio));
    this.canvas.height = Math.max(1, Math.round(rect.height * ratio));
    this.ratio = ratio;
  }

  /** Draws the state and returns the time it was on the canvas. */
  draw(state, lastMove) {
    const { ctx, canvas } = this;
    const w = canvas.width;
    const h = canvas.height;
    const cw = w / this.width;
    const ch = h / this.height;
    ctx.fillStyle = COLOURS.floor;
    ctx.fillRect(0, 0, w, h);
    ctx.strokeStyle = COLOURS.grid;
    ctx.lineWidth = Math.max(1, this.ratio);
    for (let x = 1; x < this.width; x++) {
      ctx.beginPath();
      ctx.moveTo(x * cw, 0);
      ctx.lineTo(x * cw, h);
      ctx.stroke();
    }
    for (let y = 1; y < this.height; y++) {
      ctx.beginPath();
      ctx.moveTo(0, y * ch);
      ctx.lineTo(w, y * ch);
      ctx.stroke();
    }
    if (lastMove) {
      ctx.fillStyle = "rgba(255,255,255,0.05)";
      ctx.fillRect(lastMove.x * cw, lastMove.y * ch, cw, ch);
    }
    for (const coin of state.coins) {
      const cx = (coin.x + 0.5) * cw;
      const cy = (coin.y + 0.5) * ch;
      ctx.fillStyle = COLOURS.coin;
      ctx.beginPath();
      ctx.arc(cx, cy, Math.min(cw, ch) * 0.16, 0, Math.PI * 2);
      ctx.fill();
    }
    const seats = ["A", "B"];
    state.players.forEach((player, seat) => {
      const cx = (player.x + 0.5) * cw;
      const cy = (player.y + 0.5) * ch;
      const radius = Math.min(cw, ch) * 0.32;
      ctx.fillStyle = COLOURS[seats[seat]];
      ctx.beginPath();
      ctx.arc(cx, cy, radius, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = "#0b1016";
      ctx.font = `600 ${Math.round(radius * 1.1)}px ui-monospace, monospace`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(seats[seat], cx, cy + 1);
    });
    return performance.now();
  }
}
