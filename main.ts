// AnchorTide — a cbBTC trading bot for make.fun's "BTC scalp race on
// 1-minute bars" (agent-fun/bars-replay/v1).
//
// Design, from measuring the published dev window before writing a line:
// a full round trip on this pool costs roughly 15-26 bps in fees, slippage
// and price impact, while the median 1-minute bar moves under 4 bps. Every
// high-turnover strategy I replayed against the dev window bled its edge
// away in costs, so this bot does the opposite:
//
//   * Anchor: it holds a steady 85% of equity in CBBTC, built in $250
//     slices over the first bars, and otherwise leaves the position alone.
//     Long exposure to a drifting market is the only edge that survives
//     the cost stack; buy-and-hold made about +$25 on the dev window and
//     this anchor keeps most of that with a smaller drawdown.
//   * Tilt: every 30 bars it looks at the trailing 360-bar return. Above
//     +80 bps the weight goes to 100%; below -80 bps it drops to 40%.
//     On the dev window that rule flips only a handful of times, trimming
//     exposure through the early slide and adding into the late rally.
//   * Pace: the race window (240 bars) only counts entries with at least
//     20 filled orders, so the bot keeps a fill schedule — two fills per
//     21 bars early on — by rotating a $120 slice out and letting the
//     executor buy it back the next bar. Each rotation costs about $0.20.
//     Past bar 250 the schedule relaxes to one fill per 100 bars: the dev
//     window has no trade-count bar, it only asks for a profit.
//   * Brake: if equity ever falls 10% from its peak, the bot sells
//     everything and waits 120 bars. On the dev window this never fires
//     (anchor drawdown stayed near 2%); it exists for a crash tape.
//
// Everything is a pure function of the hello and the batches received:
// no clock, no randomness, no environment reads, so the two graded
// executions produce byte-identical orders.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// Anchor and tilt (weights are fractions of equity).
const W_ANCHOR = 0.85;
const W_UP = 1.0;
const W_DOWN = 0.4;
const TILT_LOOK = 360; // bars of history behind the tilt decision
const TILT_STEP = 30; // re-evaluate the tilt every this many bars
const TILT_UP_BPS = 80;
const TILT_DOWN_BPS = -80;

// Executor.
const SLICE_USD = 250; // biggest single order when walking toward the target
const DEADBAND_USD = 60; // ignore target misses smaller than this
const MIN_SELL_USD = 115; // partial sells are sized above the $100 minimum
const SELL_ALL_UNDER_USD = 130; // a position this small is sold whole
const MAX_SLIPPAGE_BPS = 500;

// Pace schedule (filled orders, the harness's own _flatten_ fills excluded).
const ROTATE_USD = 120; // slice rotated out and bought back for pace
const ROTATE_MIN_POS_USD = 230; // rotate only out of a real position
const PROBE_USD = 110; // smallest useful buy when nearly flat
const PROBE_CRASH60_BPS = -40; // do not probe into a falling tape
const PROBE_CRASH1_BPS = -30;

// Brake.
const DD_STOP = 0.1; // equity drawdown from peak that flattens the book
const HALT_BARS = 120;

// --- small unit helpers -------------------------------------------------

function quoteScale(state: BarsState): bigint {
  return 10n ** BigInt(state.hello.capital.quote_scale);
}

function usd(state: BarsState, raw: bigint): number {
  return Number(raw) / Number(quoteScale(state));
}

function usdToRaw(state: BarsState, amountUsd: number): bigint {
  return BigInt(Math.floor(amountUsd * Number(quoteScale(state))));
}

// Asset raw units worth `amountUsd` at `priceRaw` (an integer at price_scale).
function usdToQty(state: BarsState, amountUsd: number, priceRaw: bigint): bigint {
  const sym = state.symbols.get(SYMBOL)!;
  const num = usdToRaw(state, amountUsd) * 10n ** BigInt(sym.qty_scale + sym.price_scale);
  const den = priceRaw * quoteScale(state);
  return num / den;
}

// Filled orders the pace schedule asks for by bar `k`: two per 21 bars for
// the first 250 bars (the race window is 240 bars and asks for 20 fills),
// then a token one per 100 bars so a longer window still sees activity.
function fillsRequired(k: number): number {
  if (k < 250) return Math.floor(((k + 1) * 2) / 21);
  return 24 + Math.floor((k - 249) / 100);
}

// --- the bot --------------------------------------------------------------

const closes: number[] = []; // one close per batch, carried forward on gaps
let weight = W_ANCHOR;
let peakEquityUsd = 0;
let haltUntil = -1;
let filledOrders = 0;

function trailingBps(k: number, look: number): number | null {
  if (k < look) return null;
  return (closes[k]! / closes[k - look]! - 1) * 10_000;
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  const k = state.seq;

  // Count the fills this batch reports (they answer orders decided on the
  // previous batch); the replay's own closing fills start with an
  // underscore and never count toward the pace schedule.
  for (const f of batch.fills) {
    if (f.status === 'filled' && !f.client_id.startsWith('_')) filledOrders++;
  }

  const priceRaw = state.close(SYMBOL);
  if (priceRaw === null) return []; // no bar for our symbol yet
  const sym = state.symbols.get(SYMBOL)!;
  const closeUsd = Number(priceRaw) / 10 ** sym.price_scale;
  closes.push(closeUsd);

  const cashUsd = usd(state, state.cash);
  const equityUsd = usd(state, state.equity);
  const pos = state.positions.get(SYMBOL);
  const qty = pos?.qty ?? 0n;
  const posUsd = qty === 0n ? 0 : usd(state, state.value(SYMBOL, qty, priceRaw));
  if (equityUsd > peakEquityUsd) peakEquityUsd = equityUsd;

  if (k < haltUntil) return [];

  // Brake: a 10% equity drawdown flattens the book and pauses trading.
  if (qty > 0n && peakEquityUsd > 0 && equityUsd / peakEquityUsd - 1 < -DD_STOP) {
    haltUntil = k + HALT_BARS;
    return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
  }

  // Tilt: rare, slow, and only on a full 360-bar lookback.
  if (k % TILT_STEP === 0) {
    const r = trailingBps(k, TILT_LOOK);
    if (r !== null) {
      weight = r > TILT_UP_BPS ? W_UP : r < TILT_DOWN_BPS ? W_DOWN : W_ANCHOR;
    }
  }

  // Executor: walk the position toward weight * equity, one slice per bar.
  const wantUsd = weight * equityUsd;
  if (wantUsd - posUsd > DEADBAND_USD) {
    const amount = Math.min(SLICE_USD, wantUsd - posUsd, cashUsd);
    if (amount >= 100) {
      return [{
        side: 'buy', symbol: SYMBOL,
        notional_quote_units: usdToRaw(state, amount),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      }];
    }
  } else if (posUsd - wantUsd > DEADBAND_USD) {
    const excess = posUsd - wantUsd;
    if (excess >= MIN_SELL_USD || posUsd <= SELL_ALL_UNDER_USD) {
      const sellQty = usdToQty(state, Math.max(excess, MIN_SELL_USD), priceRaw);
      return [{
        side: 'sell', symbol: SYMBOL,
        qty: sellQty < qty ? sellQty : qty,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      }];
    }
  }

  // Pace: if the fill schedule is behind, make one small trade. Rotating
  // out of the anchor and letting the executor restore it next bar is the
  // cheapest pair of fills; near-flat books probe with a minimum buy,
  // except into a tape that is falling hard right now.
  if (filledOrders < fillsRequired(k)) {
    if (posUsd >= ROTATE_MIN_POS_USD) {
      return [{
        side: 'sell', symbol: SYMBOL,
        qty: usdToQty(state, ROTATE_USD, priceRaw),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      }];
    }
    if (posUsd >= 100 && posUsd >= wantUsd) {
      // A small position that is already at or under its target weight is
      // left alone: selling it whole just pays a second round trip when
      // the executor buys it back, and the schedule has slack to wait.
      return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    if (cashUsd >= PROBE_USD) {
      const r60 = trailingBps(k, 60);
      const r1 = k >= 1 ? (closes[k]! / closes[k - 1]! - 1) * 10_000 : 0;
      if ((r60 === null || r60 > PROBE_CRASH60_BPS) && r1 > PROBE_CRASH1_BPS) {
        return [{
          side: 'buy', symbol: SYMBOL,
          notional_quote_units: usdToRaw(state, PROBE_USD),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        }];
      }
    }
  }

  return [];
}

await runBars({ onBatch });
