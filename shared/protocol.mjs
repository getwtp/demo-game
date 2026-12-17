// The game's own protocol, and the whole of it.
//
// It is the app's bytes: WTP carries them and does not look inside, the relay
// forwards them and does not look inside, and the game server orders them and
// looks no further than the frame header. There is no HTTP request in this file
// and no WebSocket message format — the only transport is one WTP stream.
//
// Framing: one byte of type, two bytes of payload length (little-endian), the
// payload. A WTP stream is a byte stream, so a reader may see half a frame or
// three at once; `Decoder` keeps the remainder.
//
// The one field the server does not interpret is `at` in `MOVE` — the sender's
// wall clock when the key went down. It is copied into the broadcast so the other
// tab can measure input-to-visible across two pages. It is not part of the match
// log and is never replayed.

export const MAGIC = "demo-game/1";

export const Type = {
  JOIN: 0x01,
  MOVE: 0x02,
  LEAVE: 0x03,
  WELCOME: 0x81,
  MOVED: 0x82,
  PEER: 0x83,
  REJECT: 0x84,
};

const MAX_PAYLOAD = 512;

export const DIRS = [
  { name: "up", dx: 0, dy: -1 },
  { name: "right", dx: 1, dy: 0 },
  { name: "down", dx: 0, dy: 1 },
  { name: "left", dx: -1, dy: 0 },
];

const enc = new TextEncoder();
const dec = new TextDecoder();

function str(bytes, at) {
  const len = bytes[at];
  const value = dec.decode(bytes.subarray(at + 1, at + 1 + len));
  return { value, at: at + 1 + len };
}

function putStr(out, value) {
  const bytes = enc.encode(value);
  if (bytes.length > 255) throw new Error(`a protocol string is at most 255 bytes: ${value}`);
  out.push(bytes.length, ...bytes);
}

export function frame(type, payload) {
  const body = typeof payload === "function" ? payload() : payload;
  if (body.length > MAX_PAYLOAD) throw new Error(`payload ${body.length} over ${MAX_PAYLOAD}`);
  const out = new Uint8Array(3 + body.length);
  out[0] = type;
  out[1] = body.length & 0xff;
  out[2] = (body.length >> 8) & 0xff;
  out.set(body, 3);
  return out;
}

export const join = (room, player) =>
  frame(Type.JOIN, () => {
    const out = [];
    putStr(out, room);
    putStr(out, player);
    return Uint8Array.from(out);
  });

/** `at` is the sender's `performance.timeOrigin + performance.now()`, in ms. */
export const move = (dir, at) =>
  frame(Type.MOVE, () => {
    const out = new Uint8Array(9);
    const view = new DataView(out.buffer);
    out[0] = dir & 0xff;
    view.setFloat64(1, at, true);
    return out;
  });

export const leave = () => frame(Type.LEAVE, new Uint8Array(0));

export const welcome = (seat, seed, log) =>
  frame(Type.WELCOME, () => {
    const out = new Uint8Array(7 + log.length * 2);
    const view = new DataView(out.buffer);
    out[0] = seat & 0xff;
    view.setUint32(1, seed >>> 0, true);
    view.setUint16(5, log.length, true);
    log.forEach((entry, i) => {
      out[7 + i * 2] = entry.player;
      out[8 + i * 2] = entry.dir;
    });
    return out;
  });

export const moved = (seq, player, dir, at) =>
  frame(Type.MOVED, () => {
    const out = new Uint8Array(12);
    const view = new DataView(out.buffer);
    view.setUint16(0, seq, true);
    out[2] = player & 0xff;
    out[3] = dir & 0xff;
    view.setFloat64(4, at, true);
    return out;
  });

export const peer = (event, seat) => frame(Type.PEER, Uint8Array.of(event, seat));

export const reject = (reason) =>
  frame(Type.REJECT, () => {
    const out = [];
    putStr(out, reason);
    return Uint8Array.from(out);
  });

/** Parses the frames out of a byte stream. */
export class Decoder {
  constructor() {
    this.buffer = new Uint8Array(0);
  }

  /** Feed the bytes just read; returns the frames that are now whole. */
  push(chunk) {
    const merged = new Uint8Array(this.buffer.length + chunk.length);
    merged.set(this.buffer);
    merged.set(chunk, this.buffer.length);
    const frames = [];
    let at = 0;
    while (merged.length - at >= 3) {
      const len = merged[at + 1] | (merged[at + 2] << 8);
      if (len > MAX_PAYLOAD) throw new Error(`frame payload ${len} over ${MAX_PAYLOAD}`);
      if (merged.length - at < 3 + len) break;
      frames.push(decode(merged[at], merged.subarray(at + 3, at + 3 + len)));
      at += 3 + len;
    }
    this.buffer = merged.subarray(at);
    return frames;
  }
}

function decode(type, payload) {
  const view = new DataView(payload.buffer, payload.byteOffset, payload.length);
  switch (type) {
    case Type.JOIN: {
      const room = str(payload, 0);
      const player = str(payload, room.at);
      return { type, room: room.value, player: player.value };
    }
    case Type.MOVE:
      return { type, dir: payload[0], at: view.getFloat64(1, true) };
    case Type.LEAVE:
      return { type };
    case Type.WELCOME: {
      const seat = payload[0];
      const seed = view.getUint32(1, true);
      const count = view.getUint16(5, true);
      const log = [];
      for (let i = 0; i < count; i++) log.push({ player: payload[7 + i * 2], dir: payload[8 + i * 2] });
      return { type, seat, seed, log };
    }
    case Type.MOVED:
      return { type, seq: view.getUint16(0, true), player: payload[2], dir: payload[3], at: view.getFloat64(4, true) };
    case Type.PEER:
      return { type, event: payload[0], seat: payload[1] };
    case Type.REJECT: {
      const reason = str(payload, 0);
      return { type, reason: reason.value };
    }
    default:
      return { type, payload };
  }
}

/** The NaN-free wall clock both tabs share, in ms. */
export const now = () =>
  typeof performance === "object" ? performance.timeOrigin + performance.now() : Date.now();
