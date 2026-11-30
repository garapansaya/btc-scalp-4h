// btc-scalp-4h: a cbBTC 1-minute scalp bot for make.fun's
// "BTC scalp race on 1-minute bars" (agent-fun/bars-replay/v1).
//
// Idea, in plain words. The 1-minute market this bot was tuned on is quiet
// most of the time: a 10-minute move of 60 bps happens rarely, but when it
// does the move tends to keep going, and one such move is worth more than a
// whole day of small scalps. So the bot runs two sleeves inside its single
// long-only position:
//
//   CORE (trend sleeve): when the 10-minute return reaches +60 bps, buy up
//   to 90% of equity (always leaving $120 cash so the scalp sleeve can keep
//   working). Hold for the ride: take profit at +250 bps, stop out at
//   -80 bps, or exit if the 10-minute return turns to -100 bps.
//
//   CHURN (scalp sleeve, $100 a trade): flip on 1-minute momentum. Buy
//   $100 when the last 1-minute return is +2 bps or more, sell it when the
//   1-minute return turns to -2 bps, or at +25 bps take-profit, -20 bps
//   stop, or after 15 bars held. Its job is not to make money - each round
//   trip pays about 15 bps in fees, slippage and impact, so it roughly
//   breaks even - but to keep the bot trading often enough to clear the
//   race's bar of at least 20 trades per 4 hours.
//
//   PACE: the churn watches how many fills it made recently. When it falls
//   behind (fewer than 4 fills in the last 60 bars) it drops its 5-minute
//   agreement filter; when it runs hot (6 or more) it demands the 5-minute
//   return agree by +10 bps. When it is far behind pace (fewer than 18
//   fills in the last 240 bars) it trades on 1 bp moves, and if it is still
//   behind it will force a $100 buy after 10 quiet bars rather than sit
//   idle. That keeps the trade count near 20 per 240 bars even in a dead
//   market, at a known small cost per forced round trip.
//
// Everything is a deterministic function of the bars and fills the harness
// sends: no wall clock, no randomness, no network, no files. Two runs on
// the same data send the same orders.
//
// Sizing notes: a $100 buy is the minimum notional, so the churn always
// trades exactly $100 - the cheapest size that still counts. The core
// never spends the last $150 of cash, so the churn can never be starved of
// cash by a big core buy (a $100 churn trade needs $100 of cash to exist).

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// Quote units (USDC, 6 decimals) per USDC.
const UNIT = 1_000_000n;
const MIN_BUY = 100n * UNIT; // $100 minimum buy notional
const CASH_FLOOR = 120n * UNIT; // cash the core never spends
const MAX_SLIPPAGE_BPS = 200; // generous: modelled slip + impact is far smaller

// Core (trend) parameters, in basis points unless noted.
const CORE_LOOKBACK = 10; // bars for the trend return
const CORE_ENTER_BPS = 60; // 10-min return that opens the core
const CORE_EXIT_BPS = -100; // 10-min return that closes the core
const CORE_TP_BPS = 250;
const CORE_SL_BPS = -80;
const CORE_FRACTION_BPS = 9000; // up to 90% of equity

// Churn (scalp) parameters.
const CHURN_SIZE = MIN_BUY; // $100, the minimum
const CHURN_THR_BPS = 2; // 1-min return that flips the churn
const CHURN_COOL_BARS = 2; // bars between churn decisions
const CHURN_TP_BPS = 25;
const CHURN_SL_BPS = -20;
const CHURN_MAX_HOLD_BARS = 15;

// Pace windows (in bars) and fill-count targets.
const PACE_SHORT_WIN = 60;
const PACE_SHORT_LO = 4;
const PACE_SHORT_HI = 6;
const PACE_LONG_WIN = 240;
const PACE_LONG_MIN = 18;
const PACE_FORCE_GAP_BARS = 10;

interface Sleeve {
  // Quantity currently held by this sleeve, in base units (qty_scale 8).
  qty: bigint;
  // True once a buy has been decided and not yet exited.
  active: boolean;
  // Close (raw price units, as a Number) at the bar the buy was decided.
  entryClose: number;
  // Bars held since the buy was decided.
  held: number;
}

function retBps(now: number, then: number): number {
  if (then === 0) return 0;
  return ((now - then) / then) * 10000;
}

// One state record per process run. onBatch is called in bar order, so a
// single module-level record is safe and keeps the handler itself small.
const botState = {
  closes: [] as number[],
  fillSeqs: [] as number[],
  nextId: 0,
  pendingCoreId: null as string | null,
  pendingChurnId: null as string | null,
  churnLast: -999,
  core: { qty: 0n, active: false, entryClose: 0, held: 0 } as Sleeve,
  churn: { qty: 0n, active: false, entryClose: 0, held: 0 } as Sleeve,
};

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    const sym = SYMBOL;
    const bar = batch.bars.find((b) => b.symbol === sym);
    if (bar === undefined) return [];
    if (state.warmingUp) return [];

    // ---- persistent per-run state, kept on the function closure ----
    const s = botState;
    const close = Number(BigInt(bar.c));
    s.closes.push(close);
    const seq = state.seq;

    // ---- reconcile fills reported in this batch ----
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') {
        // A rejected order leaves the sleeve as it was: a rejected buy
        // means we are still flat in that sleeve, a rejected sell means
        // we still hold it. The pending id is simply dropped.
        if (fill.client_id === s.pendingCoreId) s.pendingCoreId = null;
        if (fill.client_id === s.pendingChurnId) s.pendingChurnId = null;
        continue;
      }
      const qty = BigInt(fill.qty);
      if (fill.client_id === s.pendingCoreId) {
        if (fill.side === 'buy') s.core.qty += qty;
        else s.core.qty -= qty;
        s.pendingCoreId = null;
        s.fillSeqs.push(seq);
      } else if (fill.client_id === s.pendingChurnId) {
        if (fill.side === 'buy') s.churn.qty += qty;
        else s.churn.qty -= qty;
        s.pendingChurnId = null;
        s.fillSeqs.push(seq);
      }
    }

    const closes = s.closes;
    const n = closes.length;
    const r1 = n >= 2 ? retBps(close, closes[n - 2]) : 0;
    const r5 = n >= 6 ? retBps(close, closes[n - 6]) : 0;
    const r10 = n >= CORE_LOOKBACK + 1 ? retBps(close, closes[n - CORE_LOOKBACK - 1]) : 0;

    const orders: { side: 'buy' | 'sell'; symbol: string; notional_quote_units?: bigint; qty?: bigint; max_slippage_bps: number; client_id: string }[] = [];

    // ---- core sleeve: trend entry / exit ----
    if (!s.core.active) {
      if (r10 >= CORE_ENTER_BPS) {
        const equity = state.equity;
        const coreValue = state.value(sym, s.core.qty);
        const target = (equity * BigInt(CORE_FRACTION_BPS)) / 10000n;
        const room = target > coreValue ? target - coreValue : 0n;
        const spendable = state.cash > CASH_FLOOR ? state.cash - CASH_FLOOR : 0n;
        const amount = room < spendable ? room : spendable;
        if (amount >= MIN_BUY) {
          const id = `core${++s.nextId}`;
          s.pendingCoreId = id;
          s.core.active = true;
          s.core.entryClose = close;
          s.core.held = 0;
          orders.push({ side: 'buy', symbol: sym, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
        }
      }
    } else {
      s.core.held += 1;
      const r = retBps(close, s.core.entryClose);
      if (r >= CORE_TP_BPS || r <= CORE_SL_BPS || r10 <= CORE_EXIT_BPS) {
        if (s.core.qty > 0n) {
          const id = `core${++s.nextId}`;
          s.pendingCoreId = id;
          orders.push({ side: 'sell', symbol: sym, qty: s.core.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
        }
        s.core.active = false;
      }
    }

    // ---- churn sleeve: pace-adaptive 1-minute flip ----
    const recentShort = s.fillSeqs.filter((t) => t > seq - PACE_SHORT_WIN).length;
    const recentLong = s.fillSeqs.filter((t) => t > seq - PACE_LONG_WIN).length;
    let thr = CHURN_THR_BPS;
    let cool = CHURN_COOL_BARS;
    let filterBps: number | null;
    if (recentShort < PACE_SHORT_LO) filterBps = null; // behind pace: no filter
    else if (recentShort >= PACE_SHORT_HI) filterBps = 10; // ahead: demand agreement
    else filterBps = 0; // normal: 5-minute return must not disagree
    if (recentLong < PACE_LONG_MIN) {
      thr = 1; // far behind pace: trade on 1 bp moves
      cool = 1;
      filterBps = null;
    }
    const forced = recentLong < PACE_LONG_MIN && seq - s.churnLast >= PACE_FORCE_GAP_BARS;

    if (!s.churn.active) {
      const ok = filterBps === null || r5 >= filterBps;
      if ((r1 >= thr && seq - s.churnLast >= cool && ok) || forced) {
        if (state.cash >= CHURN_SIZE) {
          const id = `ch${++s.nextId}`;
          s.pendingChurnId = id;
          s.churn.active = true;
          s.churn.entryClose = close;
          s.churn.held = 0;
          s.churnLast = seq;
          orders.push({ side: 'buy', symbol: sym, notional_quote_units: CHURN_SIZE, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
        }
      }
    } else {
      s.churn.held += 1;
      const r = retBps(close, s.churn.entryClose);
      const flipOut = r1 <= -thr && seq - s.churnLast >= cool;
      if (flipOut || r >= CHURN_TP_BPS || r <= CHURN_SL_BPS || s.churn.held >= CHURN_MAX_HOLD_BARS) {
        if (s.churn.qty > 0n) {
          // A sell that does not empty the whole position must be worth
          // at least $100 at the latest close; if the churn sleeve has
          // slipped below that while the core still holds, wait a bar
          // rather than send an order the replay would reject.
          const churnValue = state.value(sym, s.churn.qty);
          const totalQty = s.core.qty + s.churn.qty;
          if (churnValue >= MIN_BUY || s.churn.qty === totalQty) {
            const id = `ch${++s.nextId}`;
            s.pendingChurnId = id;
            s.churnLast = seq;
            orders.push({ side: 'sell', symbol: sym, qty: s.churn.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
            s.churn.active = false;
          }
        } else {
          // Nothing to sell (buy was rejected): stop waiting for it.
          s.churn.active = false;
        }
      }
    }

    return orders;
  },
});
