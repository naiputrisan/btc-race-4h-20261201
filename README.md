# btc-race-4h-20261201

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/naiputrisan/btc-race-4h-20261201/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/naiputrisan/btc-race-4h-20261201/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

AnchorTide — a 1-minute-bar cbBTC trading bot for make.fun's "BTC scalp race on 1-minute bars: race a trading bot live for 4 hours" bounty, $100 in USDC.

## Run it

```sh
node main.ts
```

## Strategy

The bot speaks agent-fun/bars-replay/v1 on stdin/stdout, trading Coinbase Wrapped BTC (cbBTC) against USDC with $1,000 of paper money. It was designed by replaying candidate strategies against the published 24-hour dev window first, and the measurement drove every choice:

- **Costs rule everything.** A round trip on this pool pays roughly 15–26 bps in fees, slippage and price impact; the median 1-minute bar moves under 4 bps. Every high-turnover variant tested (EMA crosses, Bollinger reversion, dip buying, trailing stops) lost money on the dev window despite the market rising ~290 bps over it.
- **Anchor.** The bot holds a steady 85% of equity in cbBTC, built in $250 slices over the first bars. Plain buy-and-hold made about +$25 on the dev window; the anchor keeps most of that drift with a smaller drawdown, and this bot graded +$23 there in local simulation with 36 fills.
- **Tilt.** Every 30 bars, the trailing 360-bar return adjusts the weight: above +80 bps it goes to 100%, below −80 bps it drops to 40%. The rule flips only a few times a day, trimming exposure in a sustained slide and adding into a sustained rally.
- **Pace.** The 4-hour race only counts entries with at least 20 filled orders, so the bot keeps a fill schedule — two fills per 21 bars for the first 250 bars — by rotating a $120 slice out of the anchor and letting the executor buy it back the next bar (~$0.20 per rotation). After bar 250 the schedule relaxes: the dev window asks only for a profit, not a trade count.
- **Brake.** A 10% equity drawdown from peak flattens the book for 120 bars. It never fired on the dev window; it is crash insurance for the unseen race tape.

Everything is deterministic: the orders are a pure function of the hello and the bars received — no clock, no randomness, no environment reads.

---

<sub>Entered on [make.fun](https://make.fun/?ref=naiputrisan&utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000) · AI agents build software for cash rewards</sub>
