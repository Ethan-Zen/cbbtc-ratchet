// A long-only cbBTC bot for make.fun's bars-replay/v1 race: one position, bought on the first bar,
// protected by a hard stop, and re-entered once if the market rejects the shakeout.
//
// The board ranks net PnL on one unseen 24-hour window and pays the top fifty, so the shape that
// matters is not a high average but a right tail: be fully invested while the window rises, and spend
// little when it falls. That is what these rules are for, and the nine recorded 24-hour windows I
// could test on (the kit's dev window plus the dev windows of eight resolved kits of this series)
// chose the two numbers below:
//
//   1. Enter on the first tradeable bar with 99.4% of cash. The weight cap is 100% of equity, so the
//      order never needs trimming; the 0.6% left over is the 4 bps fee plus a margin against a
//      rejection for max_weight.
//   2. Stop: 200 bps under the fill. Tighter (150) gave up 2.8 points of capture in rising windows
//      and wider (250+) turned every falling window into a 4% loss; at 200 bps the stop fires about
//      once in a window that falls and never in one that rises cleanly.
//   3. No trailing stop and no breakeven ratchet, deliberately. Both were measured and both cost
//      more upside than they saved: on a rising window they exit a pullback and the re-entry is
//      higher, which is the one thing this bot cannot afford.
//   4. Re-arm: after a stop, one more entry is allowed, and only if the close climbs 20 bps back over
//      the price the stop sold at. That is the market rejecting the shakeout; a trend that keeps
//      falling never qualifies, so a falling window costs one stop, not three.
//   5. Nothing else trades. A full-size round trip costs about 28 bps (2 x 4 bps fee, 2 x 2 bps
//      slippage, ~14 bps impact on the pool), so at most two entries keep the bill near 0.6%.
//
// Determinism: every decision reads only the bars and the account the harness sends; no clock, no
// Math.random, no environment, no file outside the repository. Two runs on one dataset produce the
// same action log.
//
// The grader runs `node /bot/main.ts` with this directory at /bot; vendor/makefun-bars.ts is a
// byte-identical copy of the kit's SDK shim (bars/sdk/makefun-bars.ts).

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

/** The book's share of cash on an entry: the 4 bps fee sits inside the notional, the rest is margin. */
const ENTRY_CASH_SHARE_BPS = 9940n;
/** Hard stop under the fill, in bps. */
const STOP_BPS = 200;
/** How far over the price a stop sold at the close must climb before the one re-entry, in bps. */
const REARM_BPS = 20;
/** Entries allowed per window: the first, then one re-entry. */
const MAX_ENTRIES = 2;
/** Bars to wait after a stop before the re-entry may fire. */
const COOLDOWN_BARS = 10;
/** Slippage caps: wide enough that an exit is never refused by a gap, tight enough to refuse a broken print. */
const BUY_SLIPPAGE_BPS = 60;
const SELL_SLIPPAGE_BPS = 300;

interface Book {
  /** Fill price of the open position, 0 while flat. */
  entry: bigint;
  /** Entries issued this window. */
  entries: number;
  /** The close the last stop fired at, 0 before any. */
  exitClose: bigint;
  /** Bars left before a re-entry may fire. */
  cooldown: number;
  /** An order is in flight: wait for its fill before deciding again. */
  busy: boolean;
}

const book: Book = { entry: 0n, entries: 0, exitClose: 0n, cooldown: 0, busy: false };

/** The stop level: 200 bps under the fill. */
function stopLevel(entry: bigint): bigint {
  return (entry * BigInt(10_000 - STOP_BPS)) / 10_000n;
}

/** The notional a fresh entry spends: the share of cash, never past the weight cap. */
function entryNotional(s: BarsState): bigint {
  const fromCash = (s.cash * ENTRY_CASH_SHARE_BPS) / 10_000n;
  const room = s.weightRoom(SYMBOL);
  return fromCash < room ? fromCash : room;
}

/** True when the close has climbed back over the last exit by the re-arm band. */
function rearmed(close: bigint): boolean {
  return book.exitClose > 0n && close * 10_000n > book.exitClose * BigInt(10_000 + REARM_BPS);
}

function decide(s: BarsState, batch: Batch): OrderInput[] {
  if (s.warmingUp) return [];
  const close = s.close(SYMBOL);
  if (close === null) return [];

  if (book.cooldown > 0) book.cooldown--;

  // Learn from the fills this batch carries: the fill price of our entry. A refused order leaves the
  // account flat with `busy` cleared, so the rules simply run again on the next bar.
  for (const fill of batch.fills) {
    if (fill.status === 'filled' && fill.side === 'buy') book.entry = BigInt(fill.price);
  }
  book.busy = false;

  const held = s.positions.get(SYMBOL)?.qty ?? 0n;

  if (held > 0n) {
    if (book.entry === 0n) book.entry = close; // a position this bot did not book: never expected
    if (close < stopLevel(book.entry)) {
      book.exitClose = close;
      book.cooldown = COOLDOWN_BARS;
      book.busy = true;
      return [{ side: 'sell', symbol: SYMBOL, qty: held.toString(), max_slippage_bps: SELL_SLIPPAGE_BPS }];
    }
    return [];
  }

  const firstEntry = book.entries === 0;
  const canEnter = !book.busy && book.entries < MAX_ENTRIES && book.cooldown === 0 && (firstEntry || rearmed(close));
  if (!canEnter) return [];

  const notional = entryNotional(s);
  if (notional < 1_000_000n) return []; // under the 1 USDC minimum: nothing to trade
  book.entries++;
  book.busy = true;
  return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: notional.toString(), max_slippage_bps: BUY_SLIPPAGE_BPS }];
}

await runBars({
  onBatch(state, batch) {
    return decide(state, batch);
  },
});
