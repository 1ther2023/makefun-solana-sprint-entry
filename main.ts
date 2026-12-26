// Multi-horizon momentum with a positive-trend gate.
// Score = weighted trailing return over 6h/24h/72h (0.5/0.3/0.2), computed in
// floating point from bigint closes. Only symbols with a positive 24h return
// are eligible; if none qualify the bot holds cash. Rebalances every 12 bars
// into the top 3 eligible symbols, equal weight, capped by max_weight_bps.
// Sells settle next bar, so buys after a sell go out on the following batch.
import { BPS, runBars, type BarsState, type BuyInput, type OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE = 12;
const TOP_N = 3;
const SLIPPAGE = 10_000;
const HORIZONS: [number, number][] = [[6, 0.5], [24, 0.3], [72, 0.2]];

const history = new Map<string, (bigint | null)[]>();
let nextRebalance = 24;
let entering: string[] | null = null;

const slots = (s: BarsState) =>
  Math.min(TOP_N, s.hello.caps.max_open_positions, s.hello.caps.max_orders_per_bar);

function ret(closes: (bigint | null)[], seq: number, look: number): number | null {
  const now = closes[seq];
  const then = closes[seq - look];
  if (now == null || then == null || then === 0n) return null;
  return Number(now) / Number(then) - 1;
}

function target(state: BarsState, seq: number): string[] {
  const scored: { symbol: string; score: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const closes = history.get(symbol)!;
    const r24 = ret(closes, seq, 24);
    if (r24 === null || r24 <= 0.02) continue;
    let score = 0;
    let wsum = 0;
    for (const [look, w] of HORIZONS) {
      const r = ret(closes, seq, look);
      if (r !== null) { score += w * r; wsum += w; }
    }
    if (wsum > 0) scored.push({ symbol, score: score / wsum });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, slots(state)).map((x) => x.symbol);
}

function buys(state: BarsState, symbols: readonly string[]): BuyInput[] {
  const { caps, fees } = state.hello;
  const room = slots(state) - state.positions.size;
  const coming = symbols
    .filter((s) => !state.positions.has(s) && state.close(s) !== null)
    .slice(0, room > 0 ? room : 0);
  if (coming.length === 0) return [];
  const even = state.cash / BigInt(coming.length);
  const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
  const slice = even < byWeight ? even : byWeight;
  if (slice === 0n || slice < BigInt(fees.min_notional_quote_units)) return [];
  return coming.map((symbol) => ({
    side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: SLIPPAGE,
  }));
}

await runBars({
  onHello(state) {
    nextRebalance = Math.max(24, state.warmupBars);
  },
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const closes = history.get(symbol) ?? [];
      closes.push(state.close(symbol));
      history.set(symbol, closes);
    }
    if (entering !== null) {
      const orders = buys(state, entering);
      entering = null;
      return orders;
    }
    if (batch.seq < nextRebalance) return [];
    nextRebalance = batch.seq + REBALANCE;
    const want = target(state, batch.seq);
    const sells: OrderInput[] = [...state.positions]
      .filter(([symbol]) => !want.includes(symbol))
      .map(([symbol, p]) => ({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: SLIPPAGE }));
    if (sells.length === 0) return buys(state, want);
    entering = want;
    return sells;
  },
});
