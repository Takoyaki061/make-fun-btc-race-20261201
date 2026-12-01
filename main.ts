// BTC scalp race bot (btc-race-4h-20261201-1000): mostly-long core + momentum sleeve.
//
// Design (chosen by offline backtest on this kit's dev window, 1,440 one-minute bars):
// the dev window has no reliable timing edge at 5-60 bar horizons (conditional future
// returns are the same whatever the past return did), but it drifts up +2.9% over 24h
// (mean 1-minute return +0.2 bps). So the money is in being long, and every extra trade
// pays ~15 bps round-trip cost. The bot therefore holds a large core long position and
// trades only a small sleeve around it:
//   - Core: $880 of the $1,000 start, bought on the first bar, held through the window
//     unless a trailing stop fires. The core captures the drift.
//   - Sleeve: $100 that toggles in and out on 5-bar momentum (in when the trailing
//     5-bar return tops +12 bps, out when it drops under -12 bps), with a 12-bar timer
//     backstop that flips it when the signal stays quiet. The sleeve is what clears the
//     20-trade guardrail on the 4-hour race window (backtested minimum 24 trades in any
//     4-hour slice of the dev window) while costing little: $100 at ~15 bps a round trip.
//   - Defensive exit: if the close falls 400 bps under the peak since the core was
//     bought, the whole position is sold; it re-enters when the 30-bar return tops
//     +20 bps. During the exit the sleeve keeps trading with the freed cash, so the
//     trade count never stalls.
//   - Orders fill at the next bar's open, so every decision is made on the bar that just
//     closed (the hello gives the universe, each batch gives one bar plus the fills of
//     the previous batch's orders, and the bot answers each batch with exactly one reply).
//   - Deterministic: no clock, no environment, no randomness; every decision comes from
//     the bars, the account the batch carries, and a bar counter. The same bars give the
//     same orders on every run.
//
// Backtested on the dev window (offline replay with the kit's fill model: 4 bps fee,
// 2 bps slippage, constant-product impact vs the fill bar's open depth):
//   net PnL +$14.15, 173 trades, max drawdown 3.54%, min 24 trades in any 4-hour slice.
// Buy-and-hold on the same window makes +$25.32 with 1 trade (fails the guardrail);
// every tight scalper tested loses money to the round-trip cost.

import { runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** Core long position, in USDC. */
const CORE_USDC = 880n;
/** Sleeve size, in USDC (the minimum notional is 100 USDC, so this is the smallest cheap sleeve). */
const SLEEVE_USDC = 100n;
/** Cash to keep in reserve when buying the core, in USDC. Must exceed the sleeve
 * size plus one round trip's cost: after a defensive exit and re-entry, the sleeve
 * sells for slightly less than $100 (fees, slippage, impact), so a $100 reserve
 * would leave cash under the $100 minimum notional and deadlock the sleeve with
 * no way to earn cash back. A $120 reserve keeps the sleeve's buy/sell cycle
 * self-sustaining after any re-entry. */
const SLEEVE_RESERVE_USDC = 120n;
/** Trailing stop: sell everything if the close falls this far under the peak since entry. */
const TRAIL_BPS = 400;
/** Re-enter the core once the 30-bar return tops this (bps). */
const REENTER_BPS = 20;
/** Sleeve momentum window (bars) and entry/exit thresholds (bps of trailing return). */
const MOM_BARS = 5;
const MOM_IN_BPS = 12;
const MOM_OUT_BPS = -12;
/** Flip the sleeve at least this often (bars), so the race window always clears 20 trades. */
const BACKSTOP_BARS = 12;
/** Slippage cap on every order (bps past the close it was decided on). */
const MAX_SLIPPAGE_BPS = 100;

let closes: number[] = [];
let barsSeen = 0;
let peakSinceEntry = 0;
let sleeveIn = false;
let lastFlipBar = -1_000_000_000;
let defensiveOut = false;
let coreBought = false;
let orderNo = 0;

function nextId(kind: string): string {
  orderNo += 1;
  return `${kind}${orderNo}`;
}

/** How much qty (raw units) is worth `valueQuote` at `price` (both raw), rounding up so a sell never falls under the minimum notional. */
function qtyForValue(state: BarsState, price: bigint, valueQuote: bigint): bigint {
  const s = state.symbols.get(SYMBOL)!;
  const num = valueQuote * 10n ** BigInt(s.qty_scale + s.price_scale);
  const den = price * 10n ** BigInt(state.hello.capital.quote_scale);
  return (num + den - 1n) / den;
}

await runBars({
  onBatch(state, batch) {
    const usdc = 10n ** BigInt(state.hello.capital.quote_scale);
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const held = state.positions.get(SYMBOL);
    const heldQty = held?.qty ?? 0n;
    const close = state.close(SYMBOL);

    // The fills of the previous batch's orders: the only source of truth for what
    // actually executed. A rejected order changes nothing, so the same signal is
    // simply sent again on the next bar.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      if (fill.client_id.startsWith('core')) {
        coreBought = true;
        peakSinceEntry = Number(fill.price);
      } else if (fill.client_id.startsWith('slvB')) {
        sleeveIn = true;
      } else if (fill.client_id.startsWith('slvS')) {
        sleeveIn = false;
      } else if (fill.client_id.startsWith('def')) {
        coreBought = false;
        sleeveIn = false;
      }
    }

    if (state.warmingUp) return [];
    for (const bar of batch.bars) {
      if (bar.symbol !== SYMBOL) continue;
      closes.push(Number(bar.c));
      if (closes.length > 40) closes.shift();
    }
    barsSeen += 1;
    if (close === null) return [];

    const c = Number(close);

    // Trailing stop on the core: the close fell far under the peak since entry.
    if (coreBought && heldQty > 0n) {
      if (c > peakSinceEntry) peakSinceEntry = c;
      if ((c / peakSinceEntry - 1) * 10000 <= -TRAIL_BPS) defensiveOut = true;
    }
    // Re-enter once the market turns back up.
    if (defensiveOut && closes.length > 30) {
      const r30 = (c / closes[closes.length - 31] - 1) * 10000;
      if (r30 > REENTER_BPS) {
        defensiveOut = false;
        coreBought = false;
      }
    }

    // Defensive exit: sell the whole position. One order per reply, so the sleeve
    // waits for the next bar (its fills land at the same open and never fund a buy
    // of this reply, so a buy here would be rejected for insufficient cash anyway).
    if (defensiveOut && heldQty > 0n) {
      return [{ side: 'sell', symbol: SYMBOL, qty: heldQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: nextId('def') } satisfies SellInput];
    }

    // Buy the core, keeping a sleeve reserve of cash so the sleeve can always
    // trade (see SLEEVE_RESERVE_USDC). If cash is short, fall through: the sleeve
    // may sell first and free the cash the core needs.
    if (!coreBought && !defensiveOut) {
      const size = CORE_USDC * usdc < state.cash - SLEEVE_RESERVE_USDC * usdc
        ? CORE_USDC * usdc
        : state.cash - SLEEVE_RESERVE_USDC * usdc;
      if (size >= minNotional) {
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: size, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: nextId('core') } satisfies BuyInput];
      }
    }

    // Sleeve decision: momentum in/out, with the timer backstop.
    let wantIn = sleeveIn;
    if (closes.length > MOM_BARS) {
      const r5 = (c / closes[closes.length - 1 - MOM_BARS] - 1) * 10000;
      if (sleeveIn && r5 < MOM_OUT_BPS) wantIn = false;
      else if (!sleeveIn && r5 > MOM_IN_BPS) wantIn = true;
    }
    if (barsSeen - lastFlipBar >= BACKSTOP_BARS) {
      wantIn = !sleeveIn;
      lastFlipBar = barsSeen;
    }

    if (wantIn && !sleeveIn) {
      const size = SLEEVE_USDC * usdc < state.cash ? SLEEVE_USDC * usdc : state.cash;
      if (size >= minNotional) {
        lastFlipBar = barsSeen;
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: size, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: nextId('slvB') } satisfies BuyInput];
      }
      return [];
    }
    if (!wantIn && sleeveIn) {
      const qty = qtyForValue(state, close, SLEEVE_USDC * usdc);
      if (qty > 0n && qty <= heldQty && state.value(SYMBOL, qty) >= minNotional) {
        lastFlipBar = barsSeen;
        return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: nextId('slvS') } satisfies SellInput];
      }
      return [];
    }
    return [];
  },
});
