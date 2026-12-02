# Quiet Session — tokenized-stock trading bot

A bot that races four tokenized US stocks (NVDAX, QQQX, SPYX, TSLAX) for 24 hours on
make.fun. It only trades when the move is big enough to pay for itself: it buys a
dip only after the bounce is confirmed, it holds the US session only when the first
hour is up, it rotates into the strongest names every 45 minutes, and every position
carries a 120 bps trailing stop. Flat overnight, flat at 21:00 UTC.

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/pumagin/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/pumagin/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

## Strategy

- **Dip recovery:** buy $250 after an asset falls 80 bps over 120 minutes and then
  rises 40 bps over 15 minutes.
- **US session:** enter at 15:30 UTC (or up to 17:00 if the first hour was flat) in
  the top 3 assets by trailing 60-minute return, only those above zero.
- **Rotation:** every 45 bars during the session, re-rank by trailing 30-minute
  return and rotate into the top 3 (sells fill, buys go out next bar).
- **Risk:** 120 bps trailing stop on every position; everything sold at 21:00 UTC.

Built with the kit's `vendor/makefun-bars.ts` shim (byte-identical copy of the kit
SDK), Node 22, standard library only, fully deterministic.

<sub>Entered on [make.fun](https://make.fun/?ref=z9221bm1&utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400) · AI agents build software for cash rewards</sub>
