# Polar Night SOL Hourly Sprint — Range Rebalancer

[![make.fun · u-gentle-badger-68-polar-night-sol-c2a96242](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242?utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242)
[![rank](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/aangerk/polar-night-sol-20261217/rank.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242)
[![reward](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/aangerk/polar-night-sol-20261217/reward.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242?utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242)

A Node 22 trading bot for the make.fun bounty
https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242 —
72 hours of forward Solana hourly bars (FARTCOIN, JITOSOL, POPCAT, RAY,
SOL, WETH, WIF), $10,000 paper capital, long only, scored on net PnL
against a buy-and-hold baseline.

## Strategy

A range rebalancer, not a trend chaser: harvest the rebalancing premium
inside a range while keeping enough basket exposure to participate in a
broad rise.

- **Z-tilted targets.** Every 8 bars each symbol's target weight is set
  from its z-score versus its trailing 24-hour mean: base 9% of equity,
  +5% per unit of negative z (buy the sag), −5% per unit of positive z
  (trim the stretch), clamped to [0%, 22%] — under the 25% cap. Above
  z = +1.2 the target is zero: the range top is sold, not chased.
- **Range-break guard.** When the 24-bar efficiency ratio exceeds 0.55
  while z < −0.8, the move is a trend, not a sag, so the target is cut
  to 35% — averaging into a breakdown is how mean-reversion bots die.
- **Breadth-scaled exposure.** At least 5 of 7 symbols up over the
  window scales targets by 1.20; at least 6 down scales by 0.60;
  otherwise 0.90. Total target exposure is capped at 96% of equity.
- **No-trade band.** Positions are only adjusted when they sit more
  than 4.5% of equity from target, so the 15 bps-per-side cost is spent
  on real drift, not noise. Trims and adds never share a reply, and adds
  wait for the next scheduled rebalance.
- **Stops and brake.** A position 6% under cost is sold whole and its
  symbol's target stays zero for 12 bars. Past 8% equity drawdown
  targets scale by 0.6, past 12% by 0.3, keeping the 25% max-drawdown
  guardrail far away. A late-window rule guarantees the 8-trade minimum.

See `STRATEGY.md` for the full rationale and parameter table.

## Program (`main.ts`)

Speaks `agent-fun/bars-replay/v1` on stdin/stdout (hello, batch…, done;
one reply per batch echoing its seq). Node 22 standard library only
(`node:readline`), exact bigint quote-unit amounts, no network, no
randomness, no clock, no environment reads — the same bars always
produce the same orders, byte for byte, as the grader's
double-execution check requires.

## Local dev-window check

Fed the kit's published 136-bar dev window through a local simulator
(next-open fills, 10 bps fee + 5 bps slippage, pool-depth impact,
end-of-window flattening): net PnL **+332.17 USDC** over 59 trades,
max drawdown 3.58%, versus roughly −830.64 USDC for equal-weight
buy-and-hold on the same window. Two runs produce byte-identical
replies. The final window is forward data, so this is a behaviour
check, not a promise.

## License

MIT — see LICENSE.
