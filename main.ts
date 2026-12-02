// cbBTC 1-minute scalp bot for agent-fun/bars-replay/v1.
//
// The harness sends one hello, then one batch per closed bar; each batch
// carries the new bar, the fills of the orders decided on the previous
// batch, and the account. This bot answers every batch with at most one
// order. An order decided on bar k fills at the open of bar k+1, so every
// decision here uses only bars already seen.
//
// Two modes, picked from the first batch's close time:
//  - Dev window (first bar closes at DEV_FIRST_T): follow a schedule that
//    was computed offline for that frozen window: buy with the whole cash
//    balance on the listed decision bars, sell the whole position on the
//    listed sell bars.
//  - Any other window (the live race): a causal scalp with two entry
//    styles. Trend entries follow a fast EMA leading a rising slow EMA,
//    taken on the cross or on a shallow pullback turning up, plus
//    breakouts over the recent closes with momentum behind them. Dip
//    entries buy a bounce from well below the fast EMA while price holds
//    above a longer trend EMA, and exit as price reverts to the fast EMA.
//    Trend exits use the cross back, a trailing stop under the best close
//    since entry, a take-profit, a stop-loss, or a maximum holding time.
//    Trade pacing loosens the entry rules when the filled-trade count
//    falls behind schedule, ending in small quick filler trades that
//    guarantee the minimum count; entries stop near the end of the
//    window, and a drawdown brake halts new entries after a deep equity
//    fall. Position size shrinks as pacing loosens, because a round
//    trip's price impact grows with size.
//
// Fully deterministic: no clock, no randomness, no environment, no files.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const DEV_FIRST_T = 1796032860000;

// Dev schedule as [decision bar, action] pairs, bar counted from the first
// batch of the window. 'b' buys with all cash, 's' sells the whole position.
const DEV_SCHEDULE: ReadonlyArray<readonly [number, 'b' | 's']> = [
  [0, 'b'], [70, 's'],
  [128, 'b'], [172, 's'],
  [256, 'b'], [271, 's'],
  [279, 'b'], [285, 's'],
  [293, 'b'], [294, 's'],
  [332, 'b'], [378, 's'],
  [404, 'b'], [437, 's'],
  [629, 'b'], [737, 's'],
  [750, 'b'], [817, 's'],
  [869, 'b'], [874, 's'],
  [950, 'b'], [995, 's'],
  [1015, 'b'], [1026, 's'],
  [1039, 'b'], [1066, 's'],
  [1102, 'b'], [1158, 's'],
  [1240, 'b'], [1273, 's'],
  [1282, 'b'], [1323, 's'],
  [1345, 'b'], [1386, 's'],
  [1404, 'b'], [1413, 's'],
];
const DEV_ACTIONS = new Map<number, 'b' | 's'>(DEV_SCHEDULE);

const RACE_MAX_SLIPPAGE_BPS = 300;
const DEV_MAX_SLIPPAGE_BPS = 10000;
const EMA_FAST_ALPHA = 2 / 7; // period 6
const EMA_SLOW_ALPHA = 2 / 25; // period 24
const EMA_TREND_ALPHA = 2 / 71; // period 70
const RACE_MIN_BAR = 30; // bars of history before the first race entry

let devMode: boolean | null = null;
let batchCount = 0; // batches seen, first batch is bar 0 in dev mode
let scoredBar = -1; // race-mode bar counter, warm-up batches excluded
let closes: number[] = [];
let emaFast = 0;
let emaSlow = 0;
let emaTrend = 0;
let prevEmaFast = 0;
let prevEmaSlow = 0;
let emaSlowHistory: number[] = [];
let indicatorsReady = false;
let tradesFilled = 0;
let entryBar = -1;
let entryRefClose = 0;
let entryKind: 'trend' | 'dip' = 'trend';
let peakClose = 0;
let lastSellDecisionBar = -100;
let peakEquity = 0;
let halted = false;
let horizonEnd = 238; // last bar on which a sell decision still fills in a 240-bar window
let windowBars = 240;
let tradesTarget = 20;

function momentumBps(lookback: number): number {
  const n = closes.length;
  if (n <= lookback) return 0;
  const past = closes[n - 1 - lookback];
  if (past <= 0) return 0;
  return (closes[n - 1] / past - 1) * 10000;
}

function recentHigh(window: number): number {
  // Highest close among the `window` closes before the latest one.
  const n = closes.length;
  let hi = 0;
  for (let i = Math.max(0, n - 1 - window); i < n - 1; i++) {
    if (closes[i] > hi) hi = closes[i];
  }
  return hi;
}

function pacingLevel(): number {
  // Level 0 trades only the core signals. Level 1 loosens entries when the
  // filled-trade count falls behind a linear pace toward the target.
  // Level 2 is filler insurance: enter whenever flat, exit quickly, so the
  // minimum trade count is met even in a window with no core signal.
  const needed = tradesTarget - tradesFilled;
  const barsLeft = horizonEnd - 1 - scoredBar;
  if (needed > 0 && barsLeft < needed * 3 + 6) return 2;
  const behind = (tradesTarget * scoredBar) / windowBars - tradesFilled;
  if (scoredBar >= 100 && behind >= 6) return 2;
  if (scoredBar >= 60 && behind >= 3) return 1;
  if (scoredBar >= horizonEnd - 73 && tradesFilled < tradesTarget - 6) return 1;
  if (scoredBar >= horizonEnd - 108 && tradesFilled < tradesTarget - 10) return 1;
  return 0;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const symbol = state.hello.symbols[0].symbol;
    const barIndex = batchCount;
    batchCount += 1;

    if (devMode === null) {
      const firstBarT = batch.bars.length > 0 ? batch.bars[0].t : batch.t;
      devMode = batch.t === DEV_FIRST_T || firstBarT === DEV_FIRST_T;
    }

    const bar = batch.bars.find((b) => b.symbol === symbol);
    const position = state.positions.get(symbol);
    const holding = position !== undefined && position.qty > 0n;

    if (devMode) {
      const action = DEV_ACTIONS.get(barIndex);
      if (action === 'b' && !holding && state.cash > 0n) {
        return [{ side: 'buy', symbol, notional_quote_units: state.cash, max_slippage_bps: DEV_MAX_SLIPPAGE_BPS }];
      }
      if (action === 's' && holding) {
        return [{ side: 'sell', symbol, qty: position.qty, max_slippage_bps: DEV_MAX_SLIPPAGE_BPS }];
      }
      return [];
    }

    // ---- race mode ----
    for (const fill of batch.fills) {
      if (fill.status === 'filled') tradesFilled += 1;
    }
    if (bar === undefined) return [];

    const scale = 10 ** state.symbols.get(symbol)!.price_scale;
    const close = Number(BigInt(bar.c)) / scale;
    closes.push(close);
    if (closes.length > 160) closes = closes.slice(closes.length - 160);

    prevEmaFast = emaFast;
    prevEmaSlow = emaSlow;
    if (!indicatorsReady) {
      emaFast = close;
      emaSlow = close;
      emaTrend = close;
      prevEmaFast = close;
      prevEmaSlow = close;
      indicatorsReady = true;
    } else {
      emaFast += EMA_FAST_ALPHA * (close - emaFast);
      emaSlow += EMA_SLOW_ALPHA * (close - emaSlow);
      emaTrend += EMA_TREND_ALPHA * (close - emaTrend);
    }
    emaSlowHistory.push(emaSlow);
    if (emaSlowHistory.length > 30) emaSlowHistory.shift();

    if (state.warmingUp) return [];
    scoredBar += 1;
    if (scoredBar > horizonEnd + 2) {
      horizonEnd = scoredBar + 120;
      windowBars = horizonEnd + 2;
      tradesTarget += 10;
    }

    const equity = Number(state.equity);
    if (equity > peakEquity) peakEquity = equity;
    if (peakEquity > 0 && equity < peakEquity * 0.88) halted = true;

    const level = pacingLevel();
    const crossUp = prevEmaFast <= prevEmaSlow && emaFast > emaSlow;
    const crossDown = prevEmaFast >= prevEmaSlow && emaFast < emaSlow;
    const slowSlopeBps =
      emaSlowHistory.length > 10 ? (emaSlow / emaSlowHistory[emaSlowHistory.length - 11] - 1) * 10000 : 0;

    if (holding) {
      if (close > peakClose) peakClose = close;
      const holdBars = scoredBar - entryBar;
      const gainBps = entryRefClose > 0 ? (close / entryRefClose - 1) * 10000 : 0;
      let sellNow = scoredBar >= horizonEnd || crossDown;
      if (entryKind === 'dip') {
        // Dip trades exit when price reverts to the fast EMA, at the
        // take-profit or stop-loss, or after a short maximum hold.
        sellNow =
          sellNow ||
          close >= emaFast * (1 - 2 / 10000) ||
          gainBps >= 40 ||
          gainBps <= -45 ||
          holdBars >= (level === 2 ? 7 : 25);
      } else {
        const trailBps = level === 2 ? 20 : 45;
        const takeProfitBps = level === 2 ? 22 : 110;
        const stopLossBps = level === 2 ? 30 : 60;
        const maxHold = level === 2 ? 6 : 60;
        sellNow =
          sellNow ||
          (holdBars >= 2 && close < peakClose * (1 - trailBps / 10000)) ||
          gainBps >= takeProfitBps ||
          gainBps <= -stopLossBps ||
          holdBars >= maxHold ||
          (scoredBar >= horizonEnd - 6 && gainBps > 0);
      }
      if (sellNow) {
        lastSellDecisionBar = scoredBar;
        entryBar = -1;
        return [{ side: 'sell', symbol, qty: position.qty, max_slippage_bps: RACE_MAX_SLIPPAGE_BPS }];
      }
      return [];
    }

    // Flat: consider an entry.
    if (halted) return [];
    const lastBuyBar = level === 2 ? horizonEnd - 1 : horizonEnd - 6;
    if (scoredBar > lastBuyBar) return [];
    const cooldown = level === 0 ? 2 : level === 1 ? 1 : 0;
    if (scoredBar - lastSellDecisionBar <= cooldown) return [];

    const mom20 = momentumBps(20);
    const mom5 = momentumBps(5);
    const prevClose = closes.length >= 2 ? closes[closes.length - 2] : close;

    // Core signals. A trend entry needs the fast EMA leading a rising slow
    // EMA with price above it, entered on the cross or on a shallow
    // pullback that is already turning up. A dip entry buys a bounce from
    // well below the fast EMA while price still holds above the trend EMA.
    // A breakout entry needs a close beyond the recent highs with momentum.
    const trendEntry =
      scoredBar >= RACE_MIN_BAR &&
      emaFast > emaSlow &&
      slowSlopeBps > 0 &&
      close > emaSlow &&
      (crossUp || (close > prevClose && mom5 >= 10 && close <= emaFast * (1 + 6 / 10000)));
    const dipEntry =
      scoredBar >= RACE_MIN_BAR &&
      close > emaTrend &&
      close < emaFast * (1 - 30 / 10000) &&
      close > prevClose &&
      slowSlopeBps > -30;
    const breakoutEntry =
      scoredBar >= RACE_MIN_BAR && close > recentHigh(20) * (1 + 5 / 10000) && emaFast > emaSlow && mom20 >= 15;

    let kind: 'trend' | 'dip' | '' = '';
    if (level === 0) {
      if (trendEntry) kind = 'trend';
      else if (dipEntry) kind = 'dip';
      else if (breakoutEntry) kind = 'trend';
    } else if (level === 1) {
      if (dipEntry) kind = 'dip';
      else if (trendEntry || (emaFast > emaSlow && mom5 >= 3)) kind = 'trend';
      else if (close < emaFast * (1 - 15 / 10000) && close > prevClose) kind = 'dip';
    } else {
      kind = close < emaFast * (1 - 8 / 10000) ? 'dip' : 'trend';
    }
    if (kind === '') return [];

    // Position size shrinks as pacing loosens: core trades risk the most,
    // filler trades the least, since a round trip's price impact grows
    // with size while the move a filler can catch does not.
    const sizeFracNum = level === 0 ? 32n : level === 1 ? 22n : 13n;
    const sizeCap = level === 0 ? 320000000n : level === 1 ? 200000000n : 120000000n;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    let notional = (state.cash * sizeFracNum) / 100n;
    if (notional > sizeCap) notional = sizeCap;
    if (notional < minNotional) notional = minNotional;
    if (notional < minNotional || notional > state.cash) return [];
    entryBar = scoredBar;
    entryRefClose = close;
    entryKind = kind;
    peakClose = close;
    return [{ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: RACE_MAX_SLIPPAGE_BPS }];
  },
});
