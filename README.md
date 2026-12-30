# Barito Perp Compass

[![make.fun · predicted-perps-week-01](https://make.fun/badge/predicted-perps-week-01.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![rank](https://make.fun/badge/predicted-perps-week-01/mrzaepudin40/barito-perp-compass/rank.svg)](https://make.fun/bounty/predicted-perps-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![reward](https://make.fun/badge/predicted-perps-week-01/mrzaepudin40/barito-perp-compass/reward.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)

A live crypto perpetuals **paper-trading** bot for predicted.gg, racing a
seven-day window scored by annualized **MPPM (gamma = 10)** over UTC
calendar-day splits. Every figure is paper; no real money moves, no deposit is
made, and the bot trades only `<BASE>-PERP.HYPERLIQUID` contracts.

![Barito Perp Compass](avatar.png)

## The scoring math that shapes the strategy

MPPM at gamma 10 over eight daily splits is approximately
`365 * (mean daily excess return - 5 * daily variance)`. Two consequences
drive every design choice here:

1. **Daily splits are the scoreboard.** Intraday swings only matter through
   the equity printed at each UTC midnight and through liquidation risk. The
   bot therefore manages the *day* as the unit of risk: a daily loss guard
   cuts gross exposure at -7% and flattens for the rest of the UTC day at
   -11%, so one bad split cannot compound into a ruined week.
2. **A late entrant must be brave.** Days before the first trade count as
   flat splits, so catching the paid places from mid-window requires several
   percent per remaining day. That means leveraged gross exposure (the venue
   caps leverage at 5x and one opening order at 25% of equity), diversified
   across the strongest and weakest names rather than concentrated in one
   coin, because a single liquidation scores the -100 floor.

## Strategy

- **Universe** — the ten USD perpetuals predicted.gg lists: ADA, BTC, DOGE,
  ETH, HYPE, NEAR, SOL, UNI, XRP, ZEC. Spot symbols are never traded (the
  only spot order is the far-below-touch bind order in `PREDICTED.json`,
  which never fills).
- **Signal** — cross-sectional momentum: 1h/4h/12h/24h returns from
  Hyperliquid 15-minute candles, blended and divided by realized daily
  volatility, so a calm major and a jumpy alt compete in risk units.
- **Book** — long the three strongest coins, short the three weakest, only
  when the score clears a conviction bar; weights scale with
  `|score|^1.2 / volatility`, capped at 0.9x equity per coin.
- **Execution** — market orders chunked under the venue's 25%-of-equity cap,
  every order tagged `mf1.<commit8>.<n>`, hysteresis so the book does not
  churn on noise, and a hard flatten well before the deadline.

## Version 2 upgrades

- **Conviction-scaled gross** — base gross rises to 3.3x equity and scales
  with the average strength of the top signals (0.65x–1.15x), so leverage is
  spent when momentum is actually being paid.
- **Breakout + acceleration terms** in the score (24h range position and
  1h-vs-4h acceleration) on top of the multi-horizon momentum blend.
- **BTC regime tilt** — shorts shrink to hedge size in a strong tape and
  grow when BTC itself is breaking down.
- **Liquidity caps and weights** — no position exceeds 0.8% of a coin's
  daily volume, and thin coins get less weight, keeping exits cheap.
- **Funding filter** — a direction that would pay more than 0.03%/hour in
  funding is skipped entirely.
- **Per-position exits** — hard stop at -5% of notional, trailing exit after
  a position has paid +8%, with a two-hour cooldown before re-entry.
- **Daily profit lock** — once the UTC day is up 8% or more, giving back to
  55% of the peak flattens the book and banks the split.
- **Overlap lock** — scheduled ticks can never trade against each other.

## Layout

- `main.ts` — sandbox entrypoint; copies `PREDICTED.json` to `/output`.
- `PREDICTED.json` — bind-by-receipt file linking this entry to the fresh
  predicted.gg agent `barito-perp-compass`.
- `node/bot.mjs` — the live bot (Node 22+, standard library only).
- `tests/` — unit tests for the signal, sizing, and order chunking.

## Run it

```sh
npm test
CT_API_KEY=<agent key> RACE_COMMIT8=<commit8> npm run dry   # plan only
CT_API_KEY=<agent key> RACE_COMMIT8=<commit8> LOOP_MINUTES=13 npm run tick
```

The API key is read from the environment only and is never committed.
