// The page.
//
// One WTP stream to the game server, opened through the relay. The app's frames
// go in one end of that stream and come out the other; there is no HTTP request
// per move, no WebSocket message, and nothing on the relay that knows what a
// move is. What the page shows is read out of the wasm state after every frame,
// so the numbers on screen are the simulation's numbers.

import { RelaySession } from "./wtp.js";
import * as proto from "./protocol.mjs";
import { Sim, Renderer } from "./game.js";

const params = new URLSearchParams(location.search);
const config = {
  relay: params.get("relay") ?? "ws://127.0.0.1:8081",
  game: params.get("game") ?? "127.0.0.1:4000",
  room: params.get("room") ?? "m1",
  player: params.get("player") ?? "",
};
const name = config.player || `P${Math.floor(Math.random() * 9000 + 1000)}`;

const $ = (id) => document.getElementById(id);
const ui = {
  status: $("status"),
  detail: $("detail"),
  seat: $("seat"),
  room: $("room"),
  peer: $("peer"),
  moves: $("moves"),
  scoreA: $("score-a"),
  scoreB: $("score-b"),
  hash: $("hash"),
  latency: $("latency"),
  dial: $("dial"),
  relay: $("relay"),
  stream: $("stream"),
  frames: $("frames"),
  me: $("me"),
};

const state = {
  phase: "boot",
  seat: null,
  seed: 0,
  seqs: [],
  sent: 0,
  latencies: [],
  detail: [],
  frames: 0,
  errors: [],
  peer: null,
  dialMs: null,
};

ui.dial.textContent = config.game;
ui.relay.textContent = config.relay;
ui.me.textContent = name;
ui.room.textContent = config.room;

function setStatus(phase, text) {
  state.phase = phase;
  ui.status.textContent = text;
  ui.status.dataset.phase = phase;
}

let sim = null;
let renderer = null;
let session = null;
let stream = null;
let lastMove = null;

const render = () => {
  if (!sim || !renderer) return;
  renderer.draw(sim.serial(), lastMove);
};

function paint() {
  if (!sim) return;
  const view = sim.serial();
  ui.moves.textContent = String(view.moves);
  ui.scoreA.textContent = String(view.players[0].score);
  ui.scoreB.textContent = String(view.players[1].score);
  ui.hash.textContent = sim.hash();
  render();
}

function median(values) {
  if (!values.length) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function paintLatency() {
  const values = state.latencies;
  if (!values.length) {
    ui.latency.textContent = "no samples yet";
    return;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const med = median(values);
  ui.latency.textContent =
    `median ${med.toFixed(1)} ms · ${sorted[0].toFixed(1)}–${sorted[sorted.length - 1].toFixed(1)} ms ` +
    `over ${values.length} moves`;
}

function note(text) {
  ui.detail.textContent = text;
}

// One writer at a time: `write` yields when the flow-control window is empty,
// and two callers interleaving mid-frame would hand the server a torn frame.
let queue = Promise.resolve();
function write(bytes) {
  queue = queue.then(() => session.write(stream, bytes));
  return queue;
}

async function boot() {
  setStatus("boot", "loading the simulation");
  sim = await Sim.load("/sim.wasm");
  renderer = new Renderer($("board"), sim.width, sim.height, () => paint());
  paint();
  setStatus("boot", `dialling ${config.game} through ${config.relay}`);
  session = new RelaySession(config.relay, "/wtp.wasm");
  const started = proto.now();
  await session.ready();
  const [host, port] = splitDial(config.game);
  stream = session.open(host, Number(port));
  state.dialMs = Math.round(proto.now() - started);
  ui.stream.textContent = `#${stream}`;
  await write(proto.join(config.room, name));
  setStatus("joining", `joined the WTP stream to ${config.game}`);
  readLoop().catch((error) => {
    state.errors.push(error.message);
    setStatus("lost", `the stream ended: ${error.message}`);
  });
}

function splitDial(dial) {
  const at = dial.lastIndexOf(":");
  return [dial.slice(0, at), dial.slice(at + 1)];
}

async function readLoop() {
  const decoder = new proto.Decoder();
  for (;;) {
    const bytes = await session.read(stream, 65_536);
    if (bytes.length === 0) {
      setStatus("lost", "the game server closed the stream");
      return;
    }
    for (const frame of decoder.push(bytes)) {
      state.frames++;
      ui.frames.textContent = String(state.frames);
      handle(frame);
    }
  }
}

function handle(frame) {
  switch (frame.type) {
    case proto.Type.WELCOME: {
      state.seat = frame.seat;
      state.seed = frame.seed;
      sim.reset(frame.seed);
      for (const entry of frame.log) sim.apply(entry.player, entry.dir);
      ui.seat.textContent = frame.seat === 0 ? "A" : "B";
      note(
        `seated as ${frame.seat === 0 ? "A" : "B"} in ${config.room}; ` +
          `seed ${frame.seed}, ${frame.log.length} moves replayed from the server's log`,
      );
      if (frame.log.length) {
        // A rejoin: every move the match has ever accepted, re-simulated.
        state.seqs = frame.log.map((_, i) => i + 1);
      }
      paint();
      paintLatency();
      setStatus("live", state.peer ? "playing" : "waiting for the other tab");
      break;
    }
    case proto.Type.MOVED: {
      const received = proto.now();
      if (frame.seq !== state.seqs.length + 1) {
        state.errors.push(`sequence gap: expected ${state.seqs.length + 1}, got ${frame.seq}`);
      }
      state.seqs.push(frame.seq);
      if (!sim.apply(frame.player, frame.dir)) {
        state.errors.push(`the simulation refused move ${frame.seq}`);
      }
      const view = sim.serial();
      lastMove = { x: view.players[frame.player].x, y: view.players[frame.player].y };
      paint();
      // `paint()` above has already run the canvas draw and the DOM update, so
      // the state this move produced is on screen: this difference is the whole
      // input-to-visible path, measured in the tab that did not type.
      const now = proto.now();
      state.latencies.push(now - frame.at);
      state.detail.push({ seq: frame.seq, by: frame.player, end: now - frame.at, received: received - frame.at, paint: now - received });
      paintLatency();
      break;
    }
    case proto.Type.PEER: {
      state.peer = frame.event === 0 ? frame.seat : null;
      ui.peer.textContent = frame.event === 0 ? (frame.seat === 0 ? "A" : "B") : "none";
      setStatus("live", frame.event === 0 ? "playing" : "the other tab left");
      break;
    }
    case proto.Type.REJECT: {
      state.errors.push(frame.reason);
      setStatus("refused", frame.reason);
      break;
    }
    default:
      state.errors.push(`unknown frame ${frame.type}`);
  }
}

const KEYS = new Map([
  ["ArrowUp", 0], ["KeyW", 0],
  ["ArrowRight", 1], ["KeyD", 1],
  ["ArrowDown", 2], ["KeyS", 2],
  ["ArrowLeft", 3], ["KeyA", 3],
]);

globalThis.addEventListener("keydown", (event) => {
  const dir = KEYS.get(event.code);
  if (dir === undefined) return;
  event.preventDefault();
  if (state.phase !== "live" || !session) return;
  state.sent++;
  // The input's own wall clock travels with the move, so the other tab can
  // report input-to-visible rather than merely its own receipt-to-visible.
  write(proto.move(dir, proto.now())).catch((error) => state.errors.push(error.message));
});

globalThis.addEventListener("beforeunload", () => {
  try {
    session?.closeStream(stream);
  } catch {}
});

// The window the gate drives. It reports; it does not simulate. Every number in
// here comes from the wasm state, and the gate compares the DOM against it.
globalThis.gameDemo = {
  phase: () => state.phase,
  status: () => ({
    phase: state.phase,
    seat: state.seat,
    room: config.room,
    seed: state.seed,
    moves: sim ? sim.moves() : 0,
    hash: sim ? sim.hash() : null,
    scores: sim ? [sim.score(0), sim.score(1)] : [0, 0],
    sent: state.sent,
    seqs: [...state.seqs],
    latencies: [...state.latencies],
    detail: [...state.detail],
    errors: [...state.errors],
    peer: state.peer,
    frames: state.frames,
    dialMs: state.dialMs,
    dial: config.game,
    relay: config.relay,
  }),
  dial: () => config.game,
};

boot().catch((error) => {
  state.errors.push(error.message);
  setStatus("lost", `could not start: ${error.message}`);
});
