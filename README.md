# demo-game

Two browser tabs play each other. There is no WebSocket server and no HTTP API in the middle: the
page opens a **TCP stream** to the game server through a WTP relay, and the moves are this app's own
bytes on that stream. The browser has a socket now, so the server for a game is just a TCP listener.

```sh
npm start        # builds the wasm, starts the game server, the relay and the page
```

Then open the URL it prints in **two tabs**. Arrow keys or `WASD` move; the second tab takes the
other seat, and the match begins.

![a match in progress](docs/screenshots/01-match.png)

|  |  |
|---|---|
| ![the other tab, seat B](docs/screenshots/02-other-tab.png) | the same match from the second seat: the other tab is `A`, the moves and hash are identical |

## What runs where

```mermaid
flowchart LR
  subgraph tabA["tab A"]
    pageA["page<br/>canvas, keys, app protocol"]
    wtpA["wtp.wasm<br/>WTP client"]
    pageA --> wtpA
  end
  subgraph tabB["tab B"]
    pageB["page<br/>canvas, keys, app protocol"]
    wtpB["wtp.wasm<br/>WTP client"]
    pageB --> wtpB
  end
  wtpA -->|"WTP over one WebSocket"| relay["posthouse<br/>a WTP relay"]
  wtpB -->|"WTP over one WebSocket"| relay
  relay -->|"TCP connect()"| game["game server<br/>plain TCP listener"]
  game -->|"the match log"| game
```

- **The game** is Rust compiled to wasm (`sim/`). Integer-only, no clock, no floating point: the
  same seed and the same ordered moves produce byte-identical state, and the state hash is computed
  *inside* the module from its own canonical bytes, so an equal hash means an equal simulation and
  not an equal drawing.
- **The page** (`client/`) is a canvas renderer and a keyboard. It opens one WTP stream through the
  vendored browser host and speaks the app's protocol over it.
- **The relay** is [`posthouse`](https://github.com/getwtp/posthouse) at v0.1.1, run locally. It
  forwards bytes and enforces a port policy; it does not know what a move is, and nothing about the
  game exists on it.
- **The game server** (`server/`) is `node`, with no framework, no HTTP, no TLS, no WebSocket. It
  seats two connections, numbers the moves, keeps the log, and prints every one.

## This rides the shipped carrier, deliberately

The transport has two carriers: reliable, ordered WTP over a WebSocket, and WTP over WebTransport.
**This demo uses the first one and only the first one.** That is the deliberate choice, not a
limitation of the day: a game's state must not be unreliable, and a lost move is not a late pixel —
it is two players in different worlds. The DNS demo (milestone 1.1) is where the cheap path is
expensive; here the cheap path is the one that ships today, and nothing in this demo needs a
datagram. The `wtp.wasm` in `build/` is the pinned translator release the rest of the family loads.

There is no WebSocket *server* in this demo either. The browser holds a WebSocket to the relay
because that is what a carrier is on the browser side; the app's traffic after `CONNECT` is TCP
inside that carrier, and the destination is a plain listener the page names.

## The protocol

Five client-to-server frame types and four back, over one stream — see
[`docs/protocol.md`](docs/protocol.md) for the bytes. The short version:

| Frame | Direction | What it does |
|---|---|---|
| `JOIN` | client → server | room name, player name |
| `MOVE` | client → server | one direction, plus the key's wall clock |
| `WELCOME` | server → client | seat, seed, and **the whole match log so far** |
| `MOVED` | server → both | the next sequence number, seat, direction |
| `PEER` / `REJECT` | server → client | who else is here, and why something was refused |

The server owns the only thing two clients cannot agree on by themselves: **the order**. A move gets
the next sequence number, goes into the log, and is copied to both seats. Each client replays the
log through the same wasm, so both land on the same state.

That log is also the rejoin. A tab that reloads connects again, is handed the log, re-simulates it,
and is back at the state the other tab is showing — measured in the gate at **186 ms**.

## The gate

```sh
POSTHOUSE_DIR=../posthouse npm test        # test/match.mjs
```

One command, 32 checks, no test framework and no npm dependencies: it launches Chrome over the
DevTools protocol (the same harness pattern `getwtp/wayfarer` uses), opens two real pages, types real
key presses through `Input.dispatchKeyEvent`, and asserts the milestone's sentence:

- two tabs in one match play **100 moves**;
- both clients' **final state hashes are equal** — compared from the simulation *and* from the text
  each page renders;
- **every move was accepted exactly once**, counted three ways: each client's sequence numbers are
  contiguous `1..100`, the server printed 100 distinct `move` lines and 0 rejections, and the inputs
  the gate typed add up to 100 across the reload;
- the **median input-to-visible latency** is printed with the host and the trial range;
- a tab that **reloads mid-match rejoins** with the state intact inside 2 s;
- and the page's own rendering is held to the same count as the simulation: the move count, the
  state hash and both scores are read out of the DOM at four points in the match, so a page that
  stops updating fails even though every API returned the truth.

### Recorded

| Fact | Number | Where it comes from |
|---|---|---|
| The gate | **32/32 checks** | `npm test`, this machine, 2026-12-16, 5.7 s |
| Final state hash, both tabs | `894a19873fa60fee` | the same run, from the wasm and from the DOM of both tabs |
| Moves accepted | **100**, 0 rejected | the server's own `move` lines |
| Input-to-visible | **median 1.9 ms**, range 0.9–14.8 ms, 75 trials | measured in the tab that typed; host `DESKTOP-OKF8SI2`, loopback only |
| Rejoin after a mid-match reload | **169 ms** | from `Page.reload` to a live page whose hash equals the other tab's |

The seed is drawn per match, so the hash and the scores differ run to run — the equality is between
the two tabs and the two renderings of one run, never against a stored constant.

The latency figure is small because both tabs, the relay and the game server are on one machine, over
loopback. It is a floor for the transport, not a promise about the internet: the number that matters
for a player is the same measurement with a relay somewhere else, and this demo does not have one.

The page prints a median of its own, and it will read higher than the gate's — the page counts every
move it processed, including the ones it processed while it was the *background* tab, which Chrome
throttles to roughly 50 ms a task. The gate measures in the tab that typed, which is the one a player
is looking at.

## Run it, and what it needs

```sh
rustup target add wasm32-unknown-unknown    # once, for the simulation
npm run build                               # sim.wasm + the pinned wtp.wasm
POSTHOUSE_DIR=../posthouse npm start        # or POSTHOUSE_BIN=/path/to/posthouse
```

`npm run build` compiles `sim/` and downloads `wtp.wasm` from the translator's release, failing
closed on a digest that is not the one in `wasm-pins.json`. The browser host (`client/wtp.js`, its
transport, and `test/cdp.mjs`) is copied from `getwtp/wayfarer` at the commit recorded in the same
file — copied, not reimplemented, because this demo is about the app on top of the host.

The relay is not built here. `POSTHOUSE_DIR` names a checkout with `cargo build --release`, or
`POSTHOUSE_BIN` names the binary; the fallback is a sibling `../posthouse`.

## What this demo does not claim

- **More than two players, or a matchmaker.** Two seats, one room name, first come first seated.
- **Tick-accurate physics, or a game loop.** A move is a step. There is no interpolation, no
  rollback, no client prediction — both clients wait for the server's order, which is honest and is
  exactly why the latency figure is worth printing.
- **UDP or any datagram path.** See above: a game state must not be unreliable.
- **Anti-cheat.** A client can send any direction it likes, and the server will believe it. The state
  hash proves the two clients agree; it does not prove either of them is honest.
- **A public deployment.** These six-forwarded-socket and CPU ceilings belong to whatever relay you
  put in front (a Cloudflare Worker holds six outbound sockets per request), and a stranger-hosting
  story is not what this demo is.
- **That the relay is fast.** It forwards bytes; the number printed is this machine's.

## Layout

| Path | What |
|---|---|
| `sim/` | the game: Rust, integer-only, compiled to `wasm32-unknown-unknown` |
| `client/` | the page, the canvas renderer, and the vendored WTP host |
| `shared/protocol.mjs` | the app's framing, imported by both the page and the server |
| `server/game-server.mjs` | the plain TCP listener: seats, order, log, audit lines |
| `scripts/` | build, dev, screenshots, and starting the relay and server |
| `test/match.mjs` | the gate |
| `docs/protocol.md` | the bytes |

Code is AGPL-3.0-only; the protocol this app defines is its own and carries no extra licence.
