# The app's protocol

This is the demo's own wire, not WTP's. WTP carries a reliable, ordered byte stream between the page
and the game server; what goes in it is defined here, and the relay never looks at any of it.

There is one stream per tab, opened with a WTP `CONNECT` to the game server's `host:port`. Everything
below travels on that stream, in both directions, for the life of the match.

## Framing

```
type:u8
len:u16        little-endian, the payload length, at most 512
payload:len bytes
```

A stream is a byte stream, so a reader may see half a frame or three frames at once; both ends keep
the remainder and parse what is whole (`Decode` in `shared/protocol.mjs`).

## Frames

| type | name | payload |
|---|---|---|
| `0x01` | `JOIN` | `room:string`, `player:string` |
| `0x02` | `MOVE` | `dir:u8`, `at:f64` — the sender's wall clock, ms |
| `0x03` | `LEAVE` | empty |
| `0x81` | `WELCOME` | `seat:u8`, `seed:u32`, `count:u16`, `count × (player:u8, dir:u8)` |
| `0x82` | `MOVED` | `seq:u16`, `player:u8`, `dir:u8`, `at:f64` |
| `0x83` | `PEER` | `event:u8` (0 joined, 1 left), `seat:u8` |
| `0x84` | `REJECT` | `reason:string` |

A `string` is `len:u8` followed by that many UTF-8 bytes.

`dir` is `0` up, `1` right, `2` down, `3` left. `seat` is `0` for A and `1` for B.

## The exchange

1. The page opens the stream and sends `JOIN`. It is seated as A or B — the first two arrivals, and a
   name that already holds a seat takes it back — or refused if both seats are taken.
2. The server answers `WELCOME` with the seat, a seed for the match, and the entire match log. On a
   first join the log is empty; on a rejoin it is the whole match.
3. The page creates the simulation from the seed and applies the log in order. Both a fresh tab and a
   reloaded one take exactly this path.
4. A key press sends `MOVE`. The server gives it the next `seq`, appends `(player, dir)` to the log,
   and copies `MOVED` to **both** seats, the sender included.
5. Both pages apply the move to the same simulation and draw. The sender's own screen changes when
   the server's order comes back, not before — there is no prediction.

The `at` field is the one the server copies without reading: it is the sending page's
`performance.timeOrigin + performance.now()` at keydown, carried through so the receiving page can
report input-to-visible across two tabs. It is not part of the match log and never replayed, so it
cannot change the state.

## Why the log, and not a state snapshot

The log is the cheapest form of the thing the gate needs to be true. Both clients re-simulate it
through the same deterministic wasm, so `rejoin` and `determinism` are the same mechanism tested
twice: one tab reloads and proves the log reproduces the state; two tabs finishing prove two
independent simulations agree. Retained size is bounded by `--max-moves` (1000 by default), which is
the whole of the demo's memory policy.

## What the server does not do

It does not simulate, does not validate a move's legality, does not keep a state hash, and does not
import `sim/`. It numbers and copies. That is on purpose: the claim is that two clients agree, and a
third opinion in the middle would hide the disagreement it is meant to expose.
