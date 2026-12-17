# Strategy note — range rebalancer with a breadth throttle

## The problem

72 forward hourly bars, 7 Solana assets, $10,000 paper, long only, no
leverage, 25% max weight per name, 10 bps fee + 5 bps slippage per side,
orders fill one bar after they are decided. A prize requires net PnL
above the house buy-and-hold baseline, at least 8 trades, and max
drawdown at most 25%.

Buy-and-hold is 100% invested in equal weights from bar 0 and never
trims: it rides every bleed at full size and lets stretched names run
until they give it back. The edge available to a rules bot on this
horizon is mostly *exposure shaping*: hold a basket (so a broad rally
is not missed entirely), tilt it toward whatever has sagged below its
own mean and away from whatever has stretched above it, and throttle
total exposure when breadth says the range has become a bleed.

## Rules

| Piece | Setting |
|---|---|
| Signal | z-score vs trailing 24-bar mean (min 8 bars while history builds) |
| Target weight | 9% of equity − 5% × z, clamped [0%, 22%]; z > +1.2 → 0% |
| Range-break guard | efficiency ratio > 0.55 and z < −0.8 → target × 0.35 |
| Breadth scale | ≥5/7 up over window ×1.20; ≥6/7 down ×0.60; else ×0.90 |
| Total exposure | capped at 96% of equity |
| Cadence / band | rebalance every 8 bars; trade only past 4.5%-of-equity drift |
| Order of operations | trims alone in a reply; adds at the next rebalance |
| Hard stop | −6% vs cost → sell whole, target zero for 12 bars |
| Drawdown brake | past −8% equity drawdown targets ×0.6; past −12% ×0.3 |
| Guardrail insurance | from scored bar 54, if <10 orders sent, band 1%, else buy most oversold at 12% |
| Slippage cap | 100 bps past decision close on every order |

No clock, randomness, network, or environment reads, so two executions
on the same bars produce byte-identical action logs.

## Why these choices

- **Rebalancing premium, not prediction.** The bot never forecasts a
  direction; it systematically sells relative strength and buys
  relative weakness inside a basket it already holds. In a sideways
  or choppy tape that round trip is the harvest; the 4.5% band makes
  sure each adjustment is large enough to pay its ~0.3% round-trip
  cost several times over if the range merely persists.
- **The efficiency-ratio guard is the honesty clause.** Mean reversion
  fails exactly when the "sag" is the start of a trend. A high
  efficiency ratio (net move close to total path) with a deeply
  negative z is that signature, so the target is cut to a third
  instead of doubled down on.
- **Breadth throttle over cash-or-all-in.** A binary cash default
  forfeits rallies; full investment forfeits the bleed protection.
  Scaling between 0.60 and 1.20 keeps participation in both regimes
  while making exposure itself the risk control, backed by the
  drawdown brake for the 25% guardrail.
- **Slow redeployment on purpose.** Adding on the bar right after a
  trim was tested on the dev window and cost more in fees and
  whipsaw than it earned; adds wait for the next scheduled rebalance.
- **Known weakness:** in a smooth, one-way melt-up the z tilt trims
  winners early and the bot will lag buy-and-hold; in a one-way crash
  the basket still loses, just less. Both are accepted costs of a
  range strategy — the final window's regime is unknowable in advance,
  and this bot is built to be respectable in all of them rather than
  fitted to any one.

## Dev-window behaviour (local simulator, kit dataset)

136-bar published dev window, next-open fills with fees, slippage and
pool-depth impact: **+332.17 USDC** net, 59 trades, max drawdown 3.58%,
versus ≈ −830.64 USDC for equal-weight buy-and-hold. Cold-start
72-bar slices of the same data ranged from +466.76 to −124.14 USDC
with drawdowns under 3.6% and 22–41 trades — the guardrails (≥8
trades, ≤25% drawdown) clear with wide margins in every slice.
