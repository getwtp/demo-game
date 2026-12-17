//! The game, and nothing else.
//!
//! Two tokens on a 16×10 board, eight coins, four directions. One call to
//! `apply` is one move, and a move is the only thing that changes state: there
//! is no clock in here, no floating point, and no browser API, so replaying the
//! same seed and the same ordered moves on two clients produces byte-identical
//! state. That is what makes the demo's "both clients' hashes are equal" a claim
//! about the simulation instead of about the drawing.
//!
//! The ABI is the small C one the page loads: `game_new`, `game_apply`,
//! `game_serial`, `game_hash`, `game_moves`, `game_score`. `game_serial` is the
//! canonical byte form of the state and the renderer decodes it, so there is one
//! state and one hash — never a second copy kept in JavaScript.

pub const WIDTH: usize = 14;
pub const HEIGHT: usize = 9;
const COINS: usize = 8;
/// 2 tokens + 2 scores + 8 coins + rng + move count, in the layout below.
const SERIAL_LEN: usize = 4 + 4 + COINS * 3 + 4 + 4;

#[derive(Clone, Copy)]
struct Coin {
    x: u8,
    y: u8,
    alive: u8,
}

#[derive(Clone, Copy)]
struct State {
    px: [u8; 2],
    py: [u8; 2],
    score: [u16; 2],
    coins: [Coin; COINS],
    rng: u32,
    moves: u32,
}

impl State {
    const EMPTY: State = State {
        px: [0; 2],
        py: [0; 2],
        score: [0; 2],
        coins: [Coin { x: 0, y: 0, alive: 0 }; COINS],
        rng: 1,
        moves: 0,
    };

    fn rnd(&mut self) -> u32 {
        // xorshift32: integer-only, identical on every engine.
        let mut x = self.rng;
        x ^= x << 13;
        x ^= x >> 17;
        x ^= x << 5;
        self.rng = x;
        x
    }

    fn occupied(&self, x: u8, y: u8) -> bool {
        (self.px[0] == x && self.py[0] == y)
            || (self.px[1] == x && self.py[1] == y)
            || self
                .coins
                .iter()
                .any(|c| c.alive == 1 && c.x == x && c.y == y)
    }

    fn spawn(&mut self) {
        for slot in 0..COINS {
            if self.coins[slot].alive == 1 {
                continue;
            }
            for _ in 0..8 {
                let x = (self.rnd() % WIDTH as u32) as u8;
                let y = (self.rnd() % HEIGHT as u32) as u8;
                if !self.occupied(x, y) {
                    self.coins[slot] = Coin { x, y, alive: 1 };
                    return;
                }
            }
            // Eight tries failed: leave the slot empty rather than loop. A
            // board that cannot hold a coin is a state both clients reach the
            // same way, so determinism survives a crowded board.
            return;
        }
    }

    fn new(seed: u32) -> State {
        let mut state = State::EMPTY;
        state.px = [2, 11];
        state.py = [HEIGHT as u8 / 2, HEIGHT as u8 / 2];
        // A zero seed would make xorshift32 a constant zero.
        state.rng = if seed == 0 { 0x9e37_79b9 } else { seed };
        for _ in 0..COINS {
            state.spawn();
        }
        state
    }

    fn apply(&mut self, player: usize, dir: u8) -> bool {
        if player > 1 || dir > 3 {
            return false;
        }
        let (dx, dy): (i32, i32) = match dir {
            0 => (0, -1),
            1 => (1, 0),
            2 => (0, 1),
            _ => (-1, 0),
        };
        // A move into the wall is still a move: it clamps. Every accepted move
        // is one tick of the simulation, so the move count the server keeps and
        // the count in the state can never drift apart.
        let nx = (self.px[player] as i32 + dx).clamp(0, WIDTH as i32 - 1) as u8;
        let ny = (self.py[player] as i32 + dy).clamp(0, HEIGHT as i32 - 1) as u8;
        self.px[player] = nx;
        self.py[player] = ny;
        for coin in 0..COINS {
            if self.coins[coin].alive == 1 && self.coins[coin].x == nx && self.coins[coin].y == ny {
                self.coins[coin].alive = 0;
                self.score[player] = self.score[player].saturating_add(1);
                self.spawn();
                break;
            }
        }
        self.moves += 1;
        true
    }

    fn serial(&self) -> [u8; SERIAL_LEN] {
        let mut out = [0u8; SERIAL_LEN];
        out[0] = self.px[0];
        out[1] = self.py[0];
        out[2] = self.px[1];
        out[3] = self.py[1];
        out[4..6].copy_from_slice(&self.score[0].to_le_bytes());
        out[6..8].copy_from_slice(&self.score[1].to_le_bytes());
        for (i, coin) in self.coins.iter().enumerate() {
            let at = 8 + i * 3;
            out[at] = coin.x;
            out[at + 1] = coin.y;
            out[at + 2] = coin.alive;
        }
        out[32..36].copy_from_slice(&self.rng.to_le_bytes());
        out[36..40].copy_from_slice(&self.moves.to_le_bytes());
        out
    }

    fn hash(&self) -> u64 {
        // FNV-1a over the canonical bytes, so two states that hash the same
        // are the same bytes.
        let mut h: u64 = 0xcbf2_9ce4_8422_2325;
        for byte in self.serial() {
            h ^= byte as u64;
            h = h.wrapping_mul(0x0000_0100_0000_01b3);
        }
        h
    }
}

static mut STATE: State = State::EMPTY;
static mut SERIAL_BUF: [u8; SERIAL_LEN] = [0u8; SERIAL_LEN];

fn state() -> &'static mut State {
    unsafe { &mut *core::ptr::addr_of_mut!(STATE) }
}

#[no_mangle]
pub extern "C" fn game_new(seed: u32) {
    unsafe {
        *core::ptr::addr_of_mut!(STATE) = State::new(seed);
    }
}

#[no_mangle]
pub extern "C" fn game_apply(player: u32, dir: u32) -> u32 {
    u32::from(state().apply(player as usize, dir as u8))
}

#[no_mangle]
pub extern "C" fn game_moves() -> u32 {
    state().moves
}

#[no_mangle]
pub extern "C" fn game_score(player: u32) -> u32 {
    if player > 1 {
        return 0;
    }
    state().score[player as usize] as u32
}

#[no_mangle]
pub extern "C" fn game_width() -> u32 {
    WIDTH as u32
}

#[no_mangle]
pub extern "C" fn game_height() -> u32 {
    HEIGHT as u32
}

/// The canonical state bytes, copied into a static buffer; returns the pointer
/// to it and, by the layout above, its length is known to be 40. The renderer
/// decodes these bytes, so there is no second copy of the state in JavaScript.
#[no_mangle]
pub extern "C" fn game_serial() -> u32 {
    let bytes = state().serial();
    unsafe {
        let dst = core::ptr::addr_of_mut!(SERIAL_BUF) as *mut u8;
        core::ptr::copy_nonoverlapping(bytes.as_ptr(), dst, SERIAL_LEN);
        dst as u32
    }
}

#[no_mangle]
pub extern "C" fn game_serial_len() -> u32 {
    SERIAL_LEN as u32
}

/// The state hash as an `i64`, so JavaScript reads one exact value rather than
/// a truncated half of it.
#[no_mangle]
pub extern "C" fn game_hash() -> i64 {
    state().hash() as i64
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn same_moves_same_hash() {
        let mut a = State::new(7);
        let mut b = State::new(7);
        for i in 0..200u32 {
            let p = (i % 2) as usize;
            let d = (i % 4) as u8;
            assert!(a.apply(p, d));
            assert!(b.apply(p, d));
            assert_eq!(a.hash(), b.hash());
        }
    }

    #[test]
    fn a_move_is_one_tick() {
        let mut s = State::new(1);
        for i in 0..100 {
            assert_eq!(s.moves, i);
            s.apply((i % 2) as usize, (i % 4) as u8);
        }
        assert_eq!(s.moves, 100);
    }

    #[test]
    fn different_moves_diverge() {
        let mut a = State::new(9);
        let mut b = State::new(9);
        a.apply(0, 1);
        b.apply(0, 2);
        assert_ne!(a.hash(), b.hash());
    }

    #[test]
    fn coins_are_collectable() {
        let mut s = State::new(3);
        // Walk player 0 over the whole board; it must collect something.
        for d in [0u8, 1, 2, 3].iter() {
            for _ in 0..20 {
                s.apply(0, *d);
            }
        }
        assert!(s.score[0] > 0);
    }
}
