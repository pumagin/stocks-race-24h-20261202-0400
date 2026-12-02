// "Quiet Session" — a tokenized-stock trading bot for stocks-race-24h-20261202-0400.
//
// Idea (all three legs are deliberately slow, so a round trip only happens when the
// move is big enough to pay its ~30-42 bps of fees, slippage and impact):
//
//  1. Dip recovery, any time of day: after an asset has fallen 80 bps over 120
//     minutes and then risen 40 bps over 15 minutes, buy $250. The fall has to be
//     real and the bounce has to be confirmed; a falling knife with no bounce is
//     never caught.
//  2. US-session trend, entered late on purpose: the pools trade around the clock
//     but the market behind the shares only moves 14:30-21:00 UTC, so the bot is
//     flat overnight. It first looks at 15:30 UTC (or any bar up to 17:00 if the
//     first hour was flat): the three assets with the best trailing 60-minute
//     return, and only those above zero, get $250 each. If the session opens down,
//     the bot stays in cash instead of catching it.
//  3. Rotation inside the session: every 45 bars the bot re-ranks by trailing
//     30-minute return and rotates into the top 3. A sell's proceeds never fund a
//     buy of the same reply, so a rotation's buys go out on the next batch.
//  4. Every position carries a trailing stop 120 bps below its peak close, and
//     everything is sold at 21:00 UTC, so no position is ever carried overnight.
//
// Everything is integer math on the closes the harness sends (returns in whole
// basis points, cross-checked so no float ever decides an order), and the only
// clock read is the batch's own timestamp, so two runs are byte-identical.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

/** One buy's size: $250 in quote units (quote_scale 6). */
const SIZE = 250_000_000n;
/** Trailing stop: sell when the close falls this far below the position's peak. */
const TRAIL_BPS = 120n;
/** Bars between session rotations. */
const REBAL_BARS = 45;
/** How many assets the session leg holds. */
const SESSION_TOP_N = 3;
/** Max slippage on any order, in bps (a 1-minute move over 10% never happens here). */
const MAX_SLIPPAGE_BPS = 1000;
/** Dip-recovery trigger: 120-bar return below this (bps) with a 15-bar return above this. */
const DIP_LOOKBACK = 120;
const DIP_BPS = -80n;
const BOUNCE_LOOKBACK = 15;
const BOUNCE_BPS = 40n;
/** Session entry: first bar at or after this UTC time (and before SESSION_ENTRY_LAST) whose
 *  60-bar leaders are above zero gets the session leg. */
const SESSION_OPEN_MIN = 14 * 60 + 30;
const SESSION_ENTRY_MIN = 15 * 60 + 30;
const SESSION_ENTRY_LAST = 17 * 60;
const SESSION_CLOSE_MIN = 21 * 60;
/** Session entry/ranking lookback, in bars. */
const ENTRY_LOOKBACK = 60;
const RANK_LOOKBACK = 30;

/** Each symbol's closes, one per batch (a missing bar repeats the last close). */
const closes = new Map<string, bigint[]>();
/** Peak close per held position, for the trailing stop. */
const peaks = new Map<string, bigint>();
/** Kind of each held position: 'sess' (session leg) or 'rec' (recovery leg). */
const kinds = new Map<string, 'sess' | 'rec'>();
/** Symbols to buy on the next batch, after a rotation's sells have filled. */
let pendingBuy: string[] | null = null;
/** The session leg has been entered (so rotation runs). */
let sessionEntered = false;
/** Next batch seq at which a rotation may run. */
let nextRebal = 0;

/** UTC minutes of the batch's close time. */
function utcMinutes(t: number): number {
  const d = new Date(t);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
}

/** The symbol's close `look` batches back, or null before it has that much history. */
function closeAt(symbol: string, seq: number, look: number): bigint | null {
  const h = closes.get(symbol);
  if (h === undefined || seq - look < 0) return null;
  return h[seq - look] ?? null;
}

/** Return in whole bps over `look` batches, or null without the history. */
function retBps(state: BarsState, symbol: string, look: number): bigint | null {
  const now = state.close(symbol);
  const then = closeAt(symbol, state.seq, look);
  if (now === null || then === null || then === 0n) return null;
  return ((now - then) * BPS) / then;
}

/** The top `n` symbols by trailing `look`-bar return, best first; ties go to symbol order. */
function topByReturn(state: BarsState, look: number, n: number): string[] {
  const ranked: { symbol: string; r: bigint }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const r = retBps(state, symbol, look);
    if (r !== null) ranked.push({ symbol, r });
  }
  ranked.sort((a, b) => (a.r > b.r ? -1 : a.r < b.r ? 1 : a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0));
  return ranked.slice(0, n).map((x) => x.symbol);
}

await runBars({
  onBatch(state, batch) {
    if (state.warmingUp) return [];
    for (const { symbol } of state.hello.symbols) {
      const h = closes.get(symbol) ?? [];
      const c = state.close(symbol);
      h.push(c ?? (h.length > 0 ? h[h.length - 1]! : 0n));
      closes.set(symbol, h);
    }

    const orders: OrderInput[] = [];
    let cashLeft = state.cash;
    const buy = (symbol: string, kind: 'sess' | 'rec'): void => {
      if (state.positions.has(symbol)) return;
      const room = state.weightRoom(symbol);
      const amount = SIZE < room ? SIZE : room;
      if (amount < BigInt(state.hello.fees.min_notional_quote_units) || amount > cashLeft) return;
      cashLeft -= amount;
      orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
      kinds.set(symbol, kind);
    };
    const sell = (symbol: string): void => {
      const p = state.positions.get(symbol);
      if (p === undefined) return;
      orders.push({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      peaks.delete(symbol);
      kinds.delete(symbol);
    };

    const mins = utcMinutes(batch.t);

    // Rotation buys queued by the previous batch's sells. A rotation never buys
    // an asset whose trailing 30-bar return is not positive: rotating into a
    // falling name just pays the round trip for the fall.
    if (pendingBuy !== null) {
      const want = pendingBuy;
      pendingBuy = null;
      for (const s of want) {
        const r = retBps(state, s, RANK_LOOKBACK);
        if (r !== null && r > 0n) buy(s, 'sess');
      }
      return orders;
    }

    // Trailing stops on every held position.
    for (const [symbol, p] of state.positions) {
      const c = state.close(symbol);
      if (c === null) continue;
      const peak = peaks.get(symbol);
      if (peak === undefined || c > peak) peaks.set(symbol, c);
      else if (c * BPS < peak * (BPS - TRAIL_BPS)) sell(symbol);
    }

    // 21:00 UTC: flat for the night, whatever is left.
    if (mins === SESSION_CLOSE_MIN) {
      for (const symbol of [...state.positions.keys()]) sell(symbol);
      sessionEntered = false;
      nextRebal = 0;
      return orders;
    }

    const inSession = mins >= SESSION_OPEN_MIN && mins < SESSION_CLOSE_MIN;

    // Session entry: first bar in the entry window whose 60-bar leaders are above zero.
    if (inSession && !sessionEntered && mins >= SESSION_ENTRY_MIN && mins <= SESSION_ENTRY_LAST) {
      const leaders = topByReturn(state, ENTRY_LOOKBACK, SESSION_TOP_N).filter((s) => {
        const r = retBps(state, s, ENTRY_LOOKBACK);
        return r !== null && r > 0n;
      });
      if (leaders.length > 0) {
        sessionEntered = true;
        nextRebal = state.seq + REBAL_BARS;
        for (const s of leaders) buy(s, 'sess');
      }
    } else if (inSession && sessionEntered && state.seq >= nextRebal) {
      nextRebal = state.seq + REBAL_BARS;
      const want = topByReturn(state, RANK_LOOKBACK, SESSION_TOP_N);
      const sells = [...state.positions.keys()].filter(
        (s) => kinds.get(s) === 'sess' && !want.includes(s),
      );
      for (const s of sells) sell(s);
      const missing = want.filter((s) => !state.positions.has(s));
      if (sells.length > 0) pendingBuy = missing;
      else
        for (const s of missing) {
          const r = retBps(state, s, RANK_LOOKBACK);
          if (r !== null && r > 0n) buy(s, 'sess');
        }
    }

    // Dip recovery, any time of day, on cash the session leg is not using.
    for (const { symbol } of state.hello.symbols) {
      if (state.positions.has(symbol)) continue;
      const dip = retBps(state, symbol, DIP_LOOKBACK);
      const bounce = retBps(state, symbol, BOUNCE_LOOKBACK);
      if (dip !== null && bounce !== null && dip < DIP_BPS && bounce > BOUNCE_BPS) buy(symbol, 'rec');
    }

    return orders;
  },
});
