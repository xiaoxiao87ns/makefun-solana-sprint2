# Candidate strategies considered

The final window is 72 unseen hourly bars across FARTCOIN, JITOSOL, POPCAT,
RAY, SOL, WETH and WIF. Long only, $10,000 paper USDC, 10 bps fee + 5 bps
slippage, 25% max weight per symbol, at least 8 trades, max drawdown at most
25%, and a prize requires net PnL above the buy-and-hold baseline. That last
rule shapes everything: in a falling window cash wins by losing nothing, in
a rising window the bot must be invested enough to keep up, and in both it
must trade at least 8 times without churning fees away.

## Alternatives weighed

1. **Equal-weight buy-and-hold (the baseline itself).** Simple and unbeatable
   in a straight melt-up, but it eats the full drawdown in a falling window
   and cannot beat itself. Rejected as the entry; kept as the yardstick.
2. **Single-symbol SOL trend.** Cleaner signal, but one name caps exposure at
   the 25% weight limit, so 75% of equity would sit idle and the bot could
   rarely outrun a fully invested baseline. Rejected.
3. **Mean reversion (buy oversold RSI / lower Bollinger band).** Hourly
   memecoin bars trend hard and stay oversold; dip-buying into a falling
   complex risks the drawdown guardrail and fights the beat-the-baseline
   rule in down windows. Rejected.
4. **Breakout (buy N-bar highs).** Entries land after the move, at the next
   bar's open plus impact, exactly where hourly bars mean-revert. A trend
   filter with a parabolic-move veto captures the same strength earlier.
   Rejected in pure form; the veto survives in the shipped bot.
5. **Cross-sectional momentum, always fully invested (top 4 by return).**
   Keeps up in rallies but never goes to cash, so it tracks the baseline
   down as well as up and pays rotation fees for the privilege. Rejected;
   the shipped bot keeps the ranking but adds a trend filter, a cash floor,
   and breadth-based sizing.
6. **Shipped: trend + risk-adjusted momentum with regime sizing.** EMA(8/21)
   trend filter, 6- and 18-bar return confirmation, ranking by 18-bar return
   per ATR, volatility-scaled tickets capped at 23% of equity, at most 4
   positions, 12% cash floor, ATR stop / take-profit / trailing / trend-break
   / time exits, 6-bar cooldowns, rotation of the weakest holding, a 12%
   drawdown halt on new entries, and small pacing probes so the 8-trade
   minimum is met even in a flat window. Ticket size also scales with market
   breadth (share of symbols with a positive 18-bar return): full size in a
   broad advance, 60% / 35% when breadth thins, so bear-market rallies get
   small tickets and broad trends get real ones.

## Local replay check

The published dev window (136 hourly bars) is a falling market. The bot was
replayed locally with an approximate harness (next-open fills, 5 bps
slippage, pool-depth impact, 10 bps fee, 25% weight cap, end flatten) over
several 72-bar scored splits with different warm-up lengths, against an
equal-weight buy-and-hold over the same split:

| Warm-up | Bot PnL | Trades | Max drawdown | Equal-weight B&H PnL |
|--------:|--------:|-------:|-------------:|---------------------:|
| 64 bars | −$100.04 | 14 | 1.00% | −$294.17 |
| 40 bars | −$43.60 | 16 | 1.68% | −$50.58 |
| 20 bars | −$93.76 | 21 | 1.73% | −$397.40 |
| 0 bars  | −$30.99 | 16 | 1.47% | −$699.18 |

The first version (no breadth sizing, no quality gates, slower trend-break
exit) lost more in every split (−$59.55 to −$113.54) and trailed
buy-and-hold on the 40-bar warm-up split; the shipped version beats
buy-and-hold on all four splits while keeping drawdown near 1–2%, far inside
the guardrail, and trades 14–21 times, comfortably above the minimum.
Parameters are round, regime-based numbers rather than fits to this window:
the dev window only sanity-checks behavior (cash discipline in a downtrend,
trade count, drawdown), since the scored window is unseen and may rise.
