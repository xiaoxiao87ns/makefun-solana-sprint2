// Kestrel Sprint II — long-only hourly trend bot for agent-fun/bars-replay/v1.
//
// Universe: FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF on hourly bars,
// $10,000 paper USDC, 10 bps fee + 5 bps slippage, 25% max weight per symbol,
// scored on net PnL over an unseen 72-hour window. Guardrails: at least
// 8 trades, max drawdown at most 25%, and a prize needs net PnL above the
// buy-and-hold baseline, so the bot must stay invested in real trends yet
// sit in cash when the whole complex is falling.
//
// Design, in one paragraph: rank symbols by risk-adjusted momentum
// (18-bar return divided by ATR as a fraction of price), buy only names in a
// confirmed uptrend (EMA8 > EMA21, close above EMA21, positive 6- and 18-bar
// returns, EMA8 still rising), size inversely to volatility with a hard cap
// under the 25% weight limit, hold at most four positions with a cash floor,
// and exit on an ATR stop, a wide ATR take-profit, a trailing stop from the
// high-water mark, a trend break, or a time stop. A pacing rule takes small
// probe trades when the trade count falls behind what the 8-trade minimum
// needs, so a flat window still qualifies without forcing full size.
//
// Fully deterministic: no clock, no environment, no Math.random. All price
// math uses ratios of raw bar values, so per-symbol price scales cancel.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['FARTCOIN', 'JITOSOL', 'POPCAT', 'RAY', 'SOL', 'WETH', 'WIF'];
const SCORED_BARS = 72; // the final window is 72 hourly bars
const MAX_POSITIONS = 4;
const CASH_FLOOR = 0.12; // keep at least 12% of equity in cash
const TARGET_WEIGHT = 0.20; // base ticket before volatility scaling
const MAX_TICKET = 0.23; // stay clear of the 25% weight cap
const MAX_IMPACT_BPS = 120n; // skip tickets that would move the pool more
const BUY_SLIPPAGE_BPS = 350;
const SELL_SLIPPAGE_BPS = 500;
const COOLDOWN_BARS = 6;
const DRAWDOWN_HALT = 0.12; // stop new entries 12% below peak equity

interface Series {
  closes: number[];
  highs: number[];
  lows: number[];
}

interface Holding {
  entrySeq: number;
  entryAtrPct: number;
  peakReturn: number;
  probe: boolean;
}

const history = new Map<string, Series>();
for (const s of SYMBOLS) history.set(s, { closes: [], highs: [], lows: [] });
const holdings = new Map<string, Holding>();
const pendingBuy = new Map<string, number>(); // symbol -> seq sent
const pendingSell = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
let filledTrades = 0;
let peakEquity = 0;

function ema(values: number[], period: number): number {
  const k = 2 / (period + 1);
  let e = values[0]!;
  for (let i = 1; i < values.length; i++) e = values[i]! * k + e * (1 - k);
  return e;
}

/** ATR(14) as a fraction of the latest close. */
function atrPct(s: Series): number {
  const n = s.closes.length;
  const from = Math.max(1, n - 14);
  let sum = 0;
  let count = 0;
  for (let i = from; i < n; i++) {
    const tr = Math.max(
      s.highs[i]! - s.lows[i]!,
      Math.abs(s.highs[i]! - s.closes[i - 1]!),
      Math.abs(s.lows[i]! - s.closes[i - 1]!),
    );
    sum += tr;
    count++;
  }
  if (count === 0 || s.closes[n - 1]! <= 0) return 0.02;
  return sum / count / s.closes[n - 1]!;
}

function ret(s: Series, bars: number): number {
  const n = s.closes.length;
  if (n <= bars) return 0;
  return s.closes[n - 1]! / s.closes[n - 1 - bars]! - 1;
}

interface Signal {
  symbol: string;
  score: number;
  atr: number;
  ret6: number;
  ret18: number;
  trendUp: boolean;
  closeAboveSlow: boolean;
}

function signal(symbol: string): Signal | null {
  const s = history.get(symbol)!;
  if (s.closes.length < 26) return null;
  const close = s.closes[s.closes.length - 1]!;
  const emaFast = ema(s.closes, 8);
  const emaSlow = ema(s.closes, 21);
  const emaFastPrev = ema(s.closes.slice(0, -3), 8);
  const atr = Math.max(atrPct(s), 0.002);
  const ret6 = ret(s, 6);
  const ret18 = ret(s, 18);
  const trendUp =
    emaFast > emaSlow && close > emaSlow && emaFast > emaFastPrev && ret6 > 0 && ret18 > 0;
  return {
    symbol,
    score: ret18 / atr,
    atr,
    ret6,
    ret18,
    trendUp,
    closeAboveSlow: close > emaSlow,
  };
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  // Record history from this batch's bars.
  for (const bar of batch.bars) {
    const s = history.get(bar.symbol);
    if (!s) continue;
    s.closes.push(Number(bar.c));
    s.highs.push(Number(bar.h));
    s.lows.push(Number(bar.l));
    if (s.closes.length > 200) {
      s.closes.shift();
      s.highs.shift();
      s.lows.shift();
    }
  }

  // Bookkeeping from fills: count trades, clear pendings, stamp holdings.
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') {
      pendingBuy.delete(fill.symbol);
      pendingSell.delete(fill.symbol);
      continue;
    }
    filledTrades++;
    if (fill.side === 'buy') {
      pendingBuy.delete(fill.symbol);
      if (!holdings.has(fill.symbol)) {
        const sig = signal(fill.symbol);
        holdings.set(fill.symbol, {
          entrySeq: state.seq,
          entryAtrPct: sig?.atr ?? 0.02,
          peakReturn: 0,
          probe: false,
        });
      }
    } else {
      pendingSell.delete(fill.symbol);
      holdings.delete(fill.symbol);
      cooldownUntil.set(fill.symbol, state.seq + COOLDOWN_BARS);
    }
  }
  // Expire stale pendings (a fill or rejection lands on the next batch).
  for (const [sym, seq] of pendingBuy) if (state.seq - seq > 2) pendingBuy.delete(sym);
  for (const [sym, seq] of pendingSell) if (state.seq - seq > 2) pendingSell.delete(sym);
  // Drop holding records the account no longer shows (e.g. end flatten).
  for (const sym of [...holdings.keys()]) {
    if (!state.positions.has(sym) && !pendingBuy.has(sym)) holdings.delete(sym);
  }

  if (state.warmingUp) return [];

  const equity = Number(state.equity);
  const cash = Number(state.cash);
  if (equity > peakEquity) peakEquity = equity;
  const scoredSeq = state.seq - state.warmupBars;
  const barsLeft = SCORED_BARS - scoredSeq;
  const orders: OrderInput[] = [];

  // ---- exits first -------------------------------------------------------
  for (const [symbol, pos] of state.positions) {
    if (pendingSell.has(symbol)) continue;
    const hold = holdings.get(symbol);
    const value = Number(state.value(symbol, pos.qty));
    const cost = Number(pos.cost);
    if (cost <= 0) continue;
    const pnl = value / cost - 1;
    if (hold && pnl > hold.peakReturn) hold.peakReturn = pnl;
    const sig = signal(symbol);
    const atr = hold?.entryAtrPct ?? sig?.atr ?? 0.02;
    const heldBars = hold ? state.seq - hold.entrySeq : 0;

    const stop = pnl <= -Math.max(0.04, 2.2 * atr);
    const take = pnl >= Math.max(0.12, 5 * atr);
    const trail =
      hold !== undefined &&
      hold.peakReturn >= 0.03 &&
      hold.peakReturn - pnl >= Math.max(0.05, 2.5 * atr);
    const trendBreak =
      sig !== null &&
      heldBars >= 3 &&
      ((!sig.trendUp && sig.ret6 < -0.005) || !sig.closeAboveSlow);
    const timeExit = heldBars >= (hold?.probe ? 8 : 40);
    const probeDone = hold?.probe === true && (pnl >= 0.025 || pnl <= -0.03);

    if (stop || take || trail || trendBreak || timeExit || probeDone) {
      orders.push({
        side: 'sell',
        symbol,
        qty: pos.qty,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      pendingSell.set(symbol, state.seq);
    }
  }

  // ---- entries -----------------------------------------------------------
  const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;
  const openCount = state.positions.size + pendingBuy.size;
  const signals = SYMBOLS.map(signal)
    .filter((s): s is Signal => s !== null)
    .sort((a, b) => b.score - a.score);

  const tryBuy = (sig: Signal, weight: number): boolean => {
    if (state.positions.has(sig.symbol) || pendingBuy.has(sig.symbol)) return false;
    if ((cooldownUntil.get(sig.symbol) ?? -1) > state.seq) return false;
    const room = Number(state.weightRoom(sig.symbol));
    const spendable = cash - CASH_FLOOR * equity;
    const notional = Math.min(weight * equity, MAX_TICKET * equity, room, spendable);
    if (notional < equity * 0.02) return false; // dust tickets only pay fees
    const amount = BigInt(Math.floor(notional));
    const impact = state.impactBps(sig.symbol, amount);
    if (impact !== null && impact > MAX_IMPACT_BPS) return false;
    orders.push({
      side: 'buy',
      symbol: sig.symbol,
      notional_quote_units: amount,
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    pendingBuy.set(sig.symbol, state.seq);
    return true;
  };

  // Market breadth: in a falling complex, isolated uptrends are usually
  // bear-market rallies, so tickets shrink until most symbols trend up.
  // In a broad advance breadth is high and sizing is untouched, which is
  // what beating buy-and-hold in an up window requires.
  const breadth =
    signals.length === 0
      ? 0
      : signals.filter((s) => s.ret18 > 0).length / signals.length;
  const regimeFactor = breadth >= 0.5 ? 1 : breadth >= 0.3 ? 0.6 : 0.35;

  if (drawdown < DRAWDOWN_HALT && barsLeft > 6) {
    let slots = MAX_POSITIONS - openCount;
    for (const sig of signals) {
      if (slots <= 0) break;
      if (!sig.trendUp) continue;
      // Quality gates: the 18-bar move must be meaningful against noise
      // (score above 0.8 ATRs) and not already parabolic over 6 bars,
      // where the next hourly open is likeliest to mean-revert.
      if (sig.score < 0.8) continue;
      if (sig.ret6 > 5 * sig.atr) continue;
      // Volatility scaling: calmer trends get a fuller ticket.
      const scale = Math.min(1.15, Math.max(0.6, 0.025 / sig.atr));
      if (tryBuy(sig, TARGET_WEIGHT * scale * regimeFactor)) slots--;
    }

    // Rotation: with every slot full, swap the weakest holding for a
    // candidate whose risk-adjusted momentum is far stronger. The sale
    // fills next bar and frees the slot; the buy follows a bar later,
    // so the two legs never depend on each other's proceeds.
    if (slots <= 0 && openCount >= MAX_POSITIONS) {
      const candidate = signals.find(
        (s) =>
          s.trendUp &&
          s.score >= 0.8 &&
          s.ret6 <= 5 * s.atr &&
          !state.positions.has(s.symbol) &&
          !pendingBuy.has(s.symbol) &&
          (cooldownUntil.get(s.symbol) ?? -1) <= state.seq,
      );
      if (candidate) {
        let weakest: { symbol: string; score: number } | null = null;
        for (const symbol of state.positions.keys()) {
          if (pendingSell.has(symbol)) continue;
          const hold = holdings.get(symbol);
          if (!hold || hold.probe || state.seq - hold.entrySeq < 6) continue;
          const pos = state.positions.get(symbol)!;
          const pnl = Number(state.value(symbol, pos.qty)) / Number(pos.cost) - 1;
          if (pnl >= 0.02) continue; // let a working position run
          const sig = signals.find((s) => s.symbol === symbol);
          const score = sig?.score ?? -Infinity;
          if (!weakest || score < weakest.score) weakest = { symbol, score };
        }
        if (weakest && candidate.score > Math.max(1.2, weakest.score * 1.8)) {
          const pos = state.positions.get(weakest.symbol)!;
          orders.push({
            side: 'sell',
            symbol: weakest.symbol,
            qty: pos.qty,
            max_slippage_bps: SELL_SLIPPAGE_BPS,
          });
          pendingSell.set(weakest.symbol, state.seq);
        }
      }
    }
  }

  // ---- pacing probes for the 8-trade minimum -----------------------------
  // Round trips count twice, so open positions already promise their exit.
  const promised = filledTrades + pendingBuy.size + pendingSell.size + state.positions.size;
  const paceNeeded = Math.floor((scoredSeq + 1) / 9); // ~8 trades by bar 72, with slack
  const lateShortfall = barsLeft <= 24 && promised < 8;
  if (
    barsLeft > 4 &&
    openCount + orders.filter((o) => o.side === 'buy').length < MAX_POSITIONS &&
    (promised < paceNeeded || lateShortfall)
  ) {
    const candidate = signals.find(
      (s) =>
        !state.positions.has(s.symbol) &&
        !pendingBuy.has(s.symbol) &&
        (cooldownUntil.get(s.symbol) ?? -1) <= state.seq &&
        s.ret6 > -0.02,
    );
    if (candidate && tryBuy(candidate, 0.06)) {
      // Mark it a probe so it exits on a short leash once filled.
      holdings.set(candidate.symbol, {
        entrySeq: state.seq + 1,
        entryAtrPct: candidate.atr,
        peakReturn: 0,
        probe: true,
      });
    }
  }

  return orders;
}

await runBars({ onBatch });
