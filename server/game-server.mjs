// The game server: a plain TCP listener on 127.0.0.1, and nothing else.
//
// It has no HTTP, no TLS, no WebSocket and no framework. Two connections arrive
// — dialled by the relay because each browser tab opened a WTP stream to this
// port — and are seated as A and B. A move from either seat gets the next
// number, goes into the match log, and is copied to both seats. The server does
// not simulate the game and does not own the state: it owns the order of the
// moves, which is exactly the part two clients cannot agree on by themselves.
//
// The log is also the rejoin mechanism. A tab that reloads connects again, sends
// JOIN with its player name, gets its seat back and is handed the whole log; it
// replays the log through the same deterministic wasm and lands on the same
// state the other tab is showing.
//
// Everything it accepts is printed, one line, so the match can be audited from
// the server's side instead of only from the clients'.

import net from "node:net";
import { Decoder, Type, welcome, moved, peer, reject } from "../shared/protocol.mjs";

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};

const HOST = flag("host", "127.0.0.1");
const PORT = Number(flag("port", 0));
const MAX_MOVES = Number(flag("max-moves", 1000));
const ROOM_TTL_MS = Number(flag("room-ttl", 600_000));
const SEATS = ["A", "B"];

class Room {
  constructor(id) {
    this.id = id;
    this.seed = 1 + Math.floor(Math.random() * 0xffff_fffe);
    this.log = [];
    this.clients = [null, null];
    this.seq = 0;
    this.accepted = 0;
    this.rejected = 0;
    this.touched = Date.now();
  }

  seatOf(name) {
    return this.clients.findIndex((client) => client && client.name === name);
  }

  freeSeat() {
    return this.clients.findIndex((client) => client === null);
  }

  both() {
    return this.clients.filter(Boolean);
  }
}

const rooms = new Map();

function say(line) {
  process.stdout.write(`${line}\n`);
}

function send(client, bytes) {
  if (!client || client.socket.destroyed) return;
  client.socket.write(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
}

function broadcast(room, bytes) {
  for (const client of room.both()) send(client, bytes);
}

function leave(client) {
  const room = client.room;
  if (!room) return;
  const seat = room.clients.indexOf(client);
  if (seat < 0) return;
  room.clients[seat] = null;
  room.touched = Date.now();
  say(`leave room=${room.id} seat=${SEATS[seat]} name=${client.name} log=${room.log.length}`);
  const other = room.clients[1 - seat];
  if (other) send(other, peer(1, seat));
  client.room = null;
}

function onJoin(client, frame) {
  if (client.room) return onMove(client, frame);
  const room = rooms.get(frame.room) ?? (rooms.set(frame.room, new Room(frame.room)), rooms.get(frame.room));
  let seat = room.seatOf(frame.player);
  if (seat >= 0) {
    // A rejoin: the same name takes its seat back and displaces the stale one.
    room.clients[seat] = null;
  } else {
    seat = room.freeSeat();
  }
  if (seat < 0) {
    say(`reject room=${room.id} name=${frame.player} reason=match-full`);
    send(client, reject("this match already has two players"));
    return;
  }
  client.room = room;
  client.name = frame.player;
  room.clients[seat] = client;
  room.touched = Date.now();
  say(`join room=${room.id} seat=${SEATS[seat]} name=${frame.player} seed=${room.seed} log=${room.log.length}`);
  // The whole log, so a fresh tab and a reloaded one take the same path.
  send(client, welcome(seat, room.seed, room.log));
  // Both directions, and the joiner too: whoever arrives second must not be
  // the only one who knows the match has two players.
  const other = room.clients[1 - seat];
  if (other) {
    send(client, peer(0, 1 - seat));
    send(other, peer(0, seat));
  }
}

function onMove(client, frame) {
  const room = client.room;
  const seat = room ? room.clients.indexOf(client) : -1;
  if (seat < 0) {
    say(`reject name=${client.name ?? "?"} reason=not-seated`);
    send(client, reject("join a match before sending a move"));
    return;
  }
  if (room.log.length >= MAX_MOVES) {
    room.rejected++;
    say(`reject room=${room.id} seat=${SEATS[seat]} reason=match-full log=${room.log.length}`);
    send(client, reject("this match has played its last move"));
    return;
  }
  const seq = ++room.seq;
  room.log.push({ player: seat, dir: frame.dir });
  room.accepted++;
  room.touched = Date.now();
  say(`move room=${room.id} seq=${seq} seat=${SEATS[seat]} dir=${frame.dir} log=${room.log.length}`);
  // Copied to both seats, sender included: the sender's own tab learns the one
  // order it could not have known, and only then does anything move on screen.
  broadcast(room, moved(seq, seat, frame.dir, frame.at));
}

const server = net.createServer((socket) => {
  socket.setNoDelay(true);
  const client = { socket, name: null, room: null };
  const decoder = new Decoder();
  say(`connect from ${socket.remoteAddress}:${socket.remotePort}`);
  socket.on("data", (chunk) => {
    let frames;
    try {
      frames = decoder.push(chunk);
    } catch (error) {
      say(`reject reason=framing detail=${JSON.stringify(error.message)}`);
      socket.destroy();
      return;
    }
    for (const frame of frames) {
      if (frame.type === Type.JOIN) onJoin(client, frame);
      else if (frame.type === Type.MOVE) onMove(client, frame);
      else if (frame.type === Type.LEAVE) leave(client);
      else say(`reject reason=unknown-type type=${frame.type}`);
    }
  });
  socket.on("error", () => {});
  socket.on("close", () => {
    leave(client);
    say(`disconnect from ${socket.remoteAddress}:${socket.remotePort}`);
  });
});

setInterval(() => {
  const cutoff = Date.now() - ROOM_TTL_MS;
  for (const [id, room] of rooms) {
    if (room.both().length === 0 && room.touched < cutoff) {
      rooms.delete(id);
      say(`expire room=${id} after ${room.accepted} accepted moves`);
    }
  }
}, 30_000).unref();

function summary() {
  if (rooms.size === 0) return;
  for (const room of rooms.values()) {
    say(
      `match ${room.id}: ${room.accepted} moves accepted, ${room.rejected} rejected, ` +
        `log=${room.log.length}, seatA=${room.clients[0] ? "connected" : "absent"}, ` +
        `seatB=${room.clients[1] ? "connected" : "absent"}`,
    );
  }
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    summary();
    process.exit(0);
  });
}

server.listen(PORT, HOST, () => {
  const bound = server.address();
  say(`game listening on ${bound.address}:${bound.port}`);
});
