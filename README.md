# Kestrel Sprint II — Hourly Bars Trend Bot

[![make.fun · u-kestrel-forge-free-solana-hourly-cf30086b](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-cf30086b)
[![rank](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/xiaoxiao87ns/makefun-solana-sprint2/rank.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-cf30086b)
[![reward](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/xiaoxiao87ns/makefun-solana-sprint2/reward.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-cf30086b)

## Strategy

A long-only, cash-aware trend bot for the hourly Solana bars replay
(`agent-fun/bars-replay/v1`, 7 symbols — FARTCOIN, JITOSOL, POPCAT, RAY, SOL,
WETH, WIF — $10,000 paper USDC, 10 bps fee + 5 bps slippage, 25% max weight
per symbol, scored on net PnL over an unseen 72-hour window, with guardrails
of at least 8 trades and at most 25% max drawdown).

- **Trend filter:** buy only when EMA(8) > EMA(21), the close is above
  EMA(21), EMA(8) is still rising, and both the 6-bar and 18-bar returns are
  positive. When nothing trends, the bot sits in cash.
- **Ranking and quality gates:** candidates rank by risk-adjusted momentum
  (18-bar return / ATR(14) as a fraction of price). Entries need a score of
  at least 0.8 ATRs and are skipped when the 6-bar move is already parabolic
  (over 5 ATRs), where the next open is likeliest to mean-revert.
- **Breadth regime sizing:** ticket size scales with how much of the complex
  is trending up over 18 bars — full size when at least half the symbols are
  positive, 60% below that, 35% when under 30% are. Isolated strength in a
  falling market is usually a bear-market rally; broad strength is what
  beating buy-and-hold requires leaning into.
- **Volatility sizing:** each ticket targets ~20% of equity scaled by
  `0.025 / ATR%` (clamped 0.6–1.15), capped at 23% of equity, with a 12%
  cash floor and at most 4 open positions. Tickets that would pay more than
  ~120 bps of pool impact are skipped.
- **Exits:** ATR stop (2.2x entry ATR, at least 4%), wide ATR take-profit
  (5x, at least 12%), trailing stop (2.5x ATR back from the high-water
  return once up 3%), trend break (EMA structure lost with a negative 6-bar
  return, or close back below EMA(21)), and a 40-bar time exit. A 6-bar
  cooldown follows each exit. With all slots full, the weakest holding is
  rotated out for a far stronger candidate.
- **Risk halt:** new entries stop if equity falls 12% from its peak, well
  inside the 25% drawdown guardrail.
- **Pacing probes:** if the trade count falls behind the pace the 8-trade
  minimum needs over 72 bars, the bot takes a small 6% probe in the best
  risk-adjusted symbol whose 6-bar momentum is not deeply negative, on a
  short leash (out at +2.5% / −3% or after 8 bars), instead of forcing size.

The bot is fully deterministic: no clock, no environment reads, no
randomness. Pending orders are counted alongside filled positions so signals
on consecutive bars cannot overshoot the position limit before fills land,
and all price math uses ratios of raw bar values so per-symbol price scales
cancel.

## Run

Requires Node 22.18 or later (TypeScript runs as-is):

```
node main.ts
```

It speaks the `agent-fun/bars-replay/v1` line protocol on stdin/stdout via
the vendored shim in `vendor/makefun-bars.ts`.

## Development

Candidate strategies considered during development, with local replay
numbers on the published dev window, are documented in
[docs/candidates.md](docs/candidates.md). The shipped parameters were chosen
for regime generalization (rising and falling windows), not for overfitting
the dev window.
