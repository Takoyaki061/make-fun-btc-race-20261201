# BTC Scalp Race Bot — "Drift Rider"

[![make.fun](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/Takoyaki061/make-fun-btc-race-20261201/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/Takoyaki061/make-fun-btc-race-20261201/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)

A bot for the [BTC scalp race on 1-minute bars](https://make.fun/bounty/btc-race-4h-20261201-1000) (agent-fun/bars-replay/v1). It trades Coinbase Wrapped BTC (cbBTC) against USDC, long only, starting from 1,000 USDC.

## Strategy

The dev window has no reliable timing edge at 5–60 bar horizons, but it drifts up, so the money is in being long and every extra trade pays ~15 bps round-trip. The bot therefore holds a large core long position and trades only a small sleeve around it:

- **Core ($850):** bought on the first bar and held, capturing the drift. Sold only by a 400 bps trailing stop, with re-entry when the 30-bar return tops +20 bps.
- **Sleeve ($100):** toggles in and out on 5-bar momentum (in above +12 bps, out below −12 bps), with a 12-bar timer backstop so the 4-hour race window always clears the 20-trade guardrail.
- **Deterministic:** no clock, no environment, no randomness — every decision comes from the bars, the account each batch carries, and a bar counter.

Backtested on the dev window (offline replay with the kit's fill model): net PnL **+$13.91**, 173 trades, max drawdown 3.54%, minimum 24 trades in any 4-hour slice. Verified with the kit's own grader (`grade-local`, process driver): net PnL +$13.905, 173 trades, 0 rejected, guardrails met, two executions reproduced byte for byte.

## Layout

- `main.ts` — the bot (Node 22, stdlib only, runs as `node /bot/main.ts`).
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's `sdk/makefun-bars.ts` shim.
- `LICENSE` — MIT.
